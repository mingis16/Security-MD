/**
 * Live demo mode (spec §13): many simulated guard phones against a running API, in real time.
 *
 * Each phone does what the real app does: signs in with its PIN, reads today's shift, clocks in
 * (signed CLOCK_IN, standing inside the site), then records a GPS fix every `sampleSeconds`, keeps
 * only useful points (same rule as the app), and uploads signed batches every `uploadEverySeconds` —
 * at once when it crosses the site boundary. A few phones are scripted to make the map interesting:
 *
 *   leaver – walks out of the site after a while (left-site alert after the grace time), may come back
 *   silent – stops sending (tracking-lost alert after the company's limit)
 *   sos    – one phone presses SOS
 *
 * Keys come from the file `pnpm db:seed` writes (demo phones only — never real devices).
 */
import { createPrivateKey, createSign, type KeyObject, randomUUID } from "node:crypto";
import {
  classifyPoint,
  type ClockBatchResponse,
  distanceM,
  distanceToPolygonM,
  type GuardEventPayload,
  type GuardShiftCard,
  type GuardToday,
  HEADER_APP_VERSION,
  keepPoint,
  MAX_PINGS_PER_BATCH,
  type PingBatchPayload,
  type PingBatchResponse,
  type PingPoint,
} from "@guardops/shared";
import { rng } from "./patrols.js";

export interface SimKeyFile {
  tenantId: string;
  pin: string;
  guards: {
    guardId: string;
    name: string;
    deviceId: string;
    siteId: string;
    shift?: "day" | "night";
    privateKey: string;
  }[];
}

export type LiveBehaviour = "steady" | "leaver" | "silent" | "sos";

export interface LiveOptions {
  api: string;
  keys: SimKeyFile;
  guards: number;
  /** Seconds between GPS fixes (the app asks the OS for one every 30 s). */
  sampleSeconds: number;
  /** Overrides the company's upload interval (seconds). */
  uploadEverySeconds?: number;
  /** Share of phones that walk out of their site (0–1), and after how long on duty. */
  leaveShare: number;
  leaveAfterSeconds: number;
  /** How long a leaver stays out before walking back (Infinity = stays out). */
  leaveForSeconds: number;
  silentShare: number;
  silentAfterSeconds: number;
  /** One phone presses SOS this long after it clocks in (null = no SOS). */
  sosAfterSeconds: number | null;
  /** Phones signing in at the same time (keeps the API from a stampede). */
  concurrency: number;
  /** Seconds between "is my shift on yet?" checks for phones with no shift right now. */
  recheckSeconds: number;
  seed: number;
  appVersion: string;
  log: (line: string) => void;
}

export const LIVE_DEFAULTS: Omit<LiveOptions, "api" | "keys" | "log"> = {
  guards: 50,
  sampleSeconds: 30,
  leaveShare: 0.05,
  leaveAfterSeconds: 180,
  leaveForSeconds: 900,
  silentShare: 0.02,
  silentAfterSeconds: 240,
  sosAfterSeconds: 120,
  concurrency: 20,
  recheckSeconds: 300,
  seed: 6,
  appVersion: "1.0.0-sim",
};

type PhoneState = "signing_in" | "waiting" | "tracking" | "silent" | "done" | "failed";

export interface LiveStats {
  phones: Record<PhoneState, number>;
  clockIns: Record<string, number>;
  batches: number;
  points: number;
  sos: number;
  errors: number;
  lastError: string | null;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

/** Moves a point `dx` metres east and `dy` metres north. */
function offset(p: { lat: number; lon: number }, dx: number, dy: number) {
  const lat = p.lat + dy / 111_320;
  return { lat, lon: p.lon + dx / (111_320 * Math.cos((p.lat * Math.PI) / 180)) };
}

/** Where a phone is and where it's heading. */
export class Walker {
  pos: { lat: number; lon: number };
  /** Distance from the centre that is safely inside the boundary. */
  readonly roam: number;
  constructor(
    readonly card: GuardShiftCard,
    private readonly random: () => number,
  ) {
    const [lon, lat] = card.site.center;
    const ring = card.site.boundary.coordinates[0]!;
    const inner = Math.min(...ring.map((c) => distanceM(card.site.center, c)));
    this.roam = Math.max(5, inner * 0.5);
    this.pos = offset({ lat, lon }, (random() - 0.5) * this.roam, (random() - 0.5) * this.roam);
  }

  private get centre() {
    return { lon: this.card.site.center[0], lat: this.card.site.center[1] };
  }

  distanceFromCentre() {
    return distanceM(this.card.site.center, [this.pos.lon, this.pos.lat]);
  }

  /** A patrolling guard: a random stride, turned back towards the middle near the edge. */
  wander(stepM: number) {
    const a = this.random() * Math.PI * 2;
    let next = offset(this.pos, Math.cos(a) * stepM, Math.sin(a) * stepM);
    if (distanceM(this.card.site.center, [next.lon, next.lat]) > this.roam) {
      next = this.towards(this.centre, stepM);
    }
    this.pos = next;
  }

  /** Walks out of the site: a target `beyondM` metres past the boundary, reached in ≥4 steps. */
  leave(target: { lat: number; lon: number }, stepM: number) {
    const d = distanceM([this.pos.lon, this.pos.lat], [target.lon, target.lat]);
    this.pos = this.towards(target, Math.max(stepM, d / 4));
  }

  goBack(stepM: number) {
    const d = this.distanceFromCentre();
    this.pos = this.towards(this.centre, Math.max(stepM, d / 4));
  }

  /** A point `beyondM` past the boundary, in a random direction. */
  outsideTarget(beyondM: number) {
    const a = this.random() * Math.PI * 2;
    const ring = this.card.site.boundary.coordinates[0]!;
    const outer = Math.max(...ring.map((c) => distanceM(this.card.site.center, c)));
    const r = outer + beyondM;
    return offset(this.centre, Math.cos(a) * r, Math.sin(a) * r);
  }

  private towards(t: { lat: number; lon: number }, stepM: number) {
    const d = distanceM([this.pos.lon, this.pos.lat], [t.lon, t.lat]);
    if (d <= stepM) return { ...t };
    const f = stepM / d;
    return {
      lat: this.pos.lat + (t.lat - this.pos.lat) * f,
      lon: this.pos.lon + (t.lon - this.pos.lon) * f,
    };
  }
}

export class SimPhone {
  state: PhoneState = "signing_in";
  card: GuardShiftCard | null = null;
  walker: Walker | null = null;
  private token: string | null = null;
  private refreshToken: string | null = null;
  private readonly key: KeyObject;
  private readonly bootId = `sim-${randomUUID().slice(0, 8)}`;
  /** Pretend the phone was switched on a while ago (monotonic clocks rarely start at 0). */
  private readonly bootOffsetMs: number;
  private readonly t0 = performance.now();
  private queue: PingPoint[] = [];
  private last: { lat: number; lon: number; elapsedMs: number } | null = null;
  private outside = false;
  private lastUploadAt = 0;
  private trackingSince = 0;
  private leaving: { target: { lat: number; lon: number }; outSince: number | null } | null = null;
  private uploadEvery = 120;
  private bufferM = 25;
  private sosSent = false;

  constructor(
    readonly guard: SimKeyFile["guards"][number],
    public behaviour: LiveBehaviour,
    private readonly sim: LiveSim,
    private readonly random: () => number,
  ) {
    this.key = createPrivateKey(guard.privateKey);
    this.bootOffsetMs = Math.round(3_600_000 + random() * 72 * 3_600_000);
  }

  private get o() {
    return this.sim.options;
  }

  elapsed() {
    return Math.round(performance.now() - this.t0 + this.bootOffsetMs);
  }

  private sign(payload: string) {
    return createSign("sha256").update(payload, "utf8").sign(this.key).toString("base64");
  }

  private async call<T>(method: string, path: string, body?: unknown, retry = true): Promise<T> {
    const res = await fetch(`${this.o.api}${path}`, {
      method,
      headers: {
        accept: "application/json",
        [HEADER_APP_VERSION]: this.o.appVersion,
        ...(body !== undefined && { "content-type": "application/json" }),
        ...(this.token && { authorization: `Bearer ${this.token}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const json = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    if (res.status === 401 && retry && this.refreshToken) {
      await this.renew();
      return this.call<T>(method, path, body, false);
    }
    if (!res.ok) {
      throw new ApiError(res.status, String(json.code ?? res.status), String(json.title ?? text));
    }
    return json as T;
  }

  private async renew() {
    try {
      const r = await this.call<{ accessToken: string; refreshToken: string }>(
        "POST",
        "/v1/auth/refresh",
        { refreshToken: this.refreshToken },
        false,
      );
      this.token = r.accessToken;
      this.refreshToken = r.refreshToken;
    } catch {
      this.token = null;
      await this.signIn();
    }
  }

  async signIn() {
    this.token = null;
    const r = await this.call<{ accessToken: string; refreshToken: string }>(
      "POST",
      "/v1/auth/guard/login",
      {
        tenantId: this.sim.options.keys.tenantId,
        deviceId: this.guard.deviceId,
        pin: this.o.keys.pin,
      },
      false,
    );
    this.token = r.accessToken;
    this.refreshToken = r.refreshToken;
  }

  /** Today's shift if it is on now (the app's "current" card), else null. */
  private async shiftNow(): Promise<{ card: GuardShiftCard; today: GuardToday } | null> {
    const today = await this.call<GuardToday>("GET", "/v1/me/today");
    const c = today.current;
    const now = Date.now();
    if (!c || c.clockedOutAt || Date.parse(c.startAt) > now || Date.parse(c.endAt) <= now) {
      return null;
    }
    return { card: c, today };
  }

  private event(type: GuardEventPayload["type"], location: boolean): string {
    const p = this.walker!.pos;
    const body: GuardEventPayload = {
      v: 1,
      id: randomUUID(),
      type,
      deviceId: this.guard.deviceId,
      assignmentId: this.card?.assignmentId ?? null,
      clientTime: new Date().toISOString(),
      clock: { bootId: this.bootId, elapsedMs: this.elapsed() },
      location: location
        ? { lat: p.lat, lon: p.lon, accuracyM: 8, fixTime: Date.now(), mocked: false }
        : null,
      selfie: null,
      offline: false,
      appVersion: this.o.appVersion,
      qr: null,
    };
    return JSON.stringify(body);
  }

  private async sendEvent(type: GuardEventPayload["type"]) {
    const payload = this.event(type, true);
    const r = await this.call<ClockBatchResponse>("POST", "/v1/me/clock", {
      clock: { bootId: this.bootId, elapsedMs: this.elapsed() },
      events: [{ payload, signature: this.sign(payload) }],
    });
    return r.results[0]!;
  }

  /** The phone's whole life: sign in → wait for a shift → clock in → track until stopped. */
  async run(signal: AbortSignal) {
    try {
      await this.signIn();
      this.state = "waiting";
      while (!signal.aborted && this.state === "waiting") {
        const on = await this.shiftNow();
        if (!on) {
          await sleep(this.o.recheckSeconds * 1000, signal);
          continue;
        }
        this.card = on.card;
        this.bufferM = on.today.boundaryBufferM;
        this.uploadEvery = this.o.uploadEverySeconds ?? on.today.tracking.uploadEverySeconds;
        this.walker = new Walker(on.card, this.random);
        if (!on.card.clockedInAt) {
          const r = await this.sendEvent("CLOCK_IN");
          this.sim.count("clockIn", r.status);
          if (r.status === "rejected" || r.status === "invalid") {
            this.sim.error(`${this.guard.name}: clock-in ${r.status} (${r.reasons.join(", ")})`);
            this.state = "failed";
            return;
          }
        }
        if (!on.today.tracking.enabled) {
          this.sim.error("Tracking is off for this company (Settings → Shift rules).");
          this.state = "done";
          return;
        }
        this.state = "tracking";
        this.trackingSince = this.lastUploadAt = performance.now();
      }
      while (!signal.aborted && this.state === "tracking") {
        // A failed upload keeps its points for the next try, like the app's queue.
        await this.tick().catch((e: unknown) =>
          this.sim.error(`${this.guard.name}: ${errText(e)}`),
        );
        await sleep(this.o.sampleSeconds * 1000, signal);
      }
    } catch (e) {
      this.state = "failed";
      this.sim.error(
        e instanceof ApiError && e.status === 429
          ? "Too many sign-ins: start the API with RATE_LIMITS=off (development only)."
          : `${this.guard.name}: ${errText(e)}`,
      );
    }
  }

  /** One GPS fix: move, keep it if useful, upload when due (at once on crossing the boundary). */
  async tick() {
    const w = this.walker!;
    const onDuty = (performance.now() - this.trackingSince) / 1000;
    const step = 6 + this.random() * 22; // a patrolling guard, metres per fix

    if (this.behaviour === "silent" && onDuty >= this.o.silentAfterSeconds) {
      this.state = "silent"; // battery died / app killed: nothing more is sent
      return;
    }
    if (this.behaviour === "sos" && !this.sosSent && this.o.sosAfterSeconds !== null) {
      if (onDuty >= this.o.sosAfterSeconds) {
        this.sosSent = true;
        const r = await this.sendEvent("SOS");
        this.sim.count("sos", r.status);
      }
    }
    if (this.behaviour === "leaver" && onDuty >= this.o.leaveAfterSeconds) {
      this.leaving ??= { target: w.outsideTarget(150 + this.random() * 250), outSince: null };
      const back =
        this.leaving.outSince !== null &&
        (performance.now() - this.leaving.outSince) / 1000 >= this.o.leaveForSeconds;
      if (back) {
        w.goBack(step);
        if (w.distanceFromCentre() <= w.roam) {
          this.behaviour = "steady"; // came back for good
          this.leaving = null;
        }
      } else w.leave(this.leaving.target, 3 * this.o.sampleSeconds);
    } else w.wander(step);

    const elapsedMs = this.elapsed();
    const accuracyM = 6 + Math.round(this.random() * 80) / 10;
    const side = classifyPoint(
      distanceToPolygonM([w.pos.lon, w.pos.lat], this.card!.site.boundary),
      accuracyM,
      this.bufferM,
    );
    if (side === "outside" && this.leaving && this.leaving.outSince === null) {
      this.leaving.outSince = performance.now();
    }
    const crossed = (side === "outside" && !this.outside) || (side === "inside" && this.outside);
    const p = { lat: w.pos.lat, lon: w.pos.lon, elapsedMs, accuracyM };
    if (keepPoint(this.last, p) || crossed) {
      this.queue.push({ ...p, speed: step / this.o.sampleSeconds, battery: 80, mocked: false });
      this.last = p;
      if (crossed) this.outside = side === "outside";
    }
    const due = (performance.now() - this.lastUploadAt) / 1000 >= this.uploadEvery;
    if (crossed || due) await this.flush();
  }

  async flush() {
    while (this.queue.length && this.card) {
      const points = this.queue.slice(0, MAX_PINGS_PER_BATCH);
      const body: PingBatchPayload = {
        v: 1,
        id: randomUUID(),
        deviceId: this.guard.deviceId,
        assignmentId: this.card.assignmentId,
        bootId: this.bootId,
        clock: { bootId: this.bootId, elapsedMs: this.elapsed() },
        points,
        appVersion: this.o.appVersion,
      };
      const payload = JSON.stringify(body);
      const r = await this.call<PingBatchResponse>("POST", "/v1/me/pings", {
        payload,
        signature: this.sign(payload),
      });
      this.queue = this.queue.slice(points.length);
      this.lastUploadAt = performance.now();
      this.sim.sent(points.length);
      if (this.o.uploadEverySeconds === undefined) this.uploadEvery = r.uploadEverySeconds;
      if (r.status === "stopped") {
        this.queue = [];
        this.state = "done"; // clocked out, shift over, or tracking switched off
        return;
      }
    }
    this.lastUploadAt = performance.now();
  }

  async clockOut() {
    if (this.state !== "tracking" || !this.walker) return;
    await this.flush().catch(() => undefined);
    const r = await this.sendEvent("CLOCK_OUT");
    this.sim.count("clockOut", r.status);
    this.state = "done";
  }
}

/** Runs the phones and keeps the numbers the terminal shows. */
export class LiveSim {
  readonly phones: SimPhone[];
  private readonly controller = new AbortController();
  private readonly counts: Record<string, Record<string, number>> = {};
  private batches = 0;
  private points = 0;
  private errors = 0;
  private lastError: string | null = null;
  private running: Promise<void>[] = [];

  constructor(readonly options: LiveOptions) {
    const random = rng(options.seed);
    const hour = new Date().getUTCHours(); // Freetown is UTC+0 all year
    const onNow = hour >= 7 && hour < 19 ? "day" : "night";
    // Prefer phones whose shift is on now, so the map fills up at once.
    const pool = [...options.keys.guards].sort(
      (a, b) => Number((b.shift ?? onNow) === onNow) - Number((a.shift ?? onNow) === onNow),
    );
    const chosen = pool.slice(0, options.guards);
    const n = chosen.length;
    const leavers = Math.round(n * options.leaveShare);
    const silent = Math.round(n * options.silentShare);
    this.phones = chosen.map((g, i) => {
      const b: LiveBehaviour =
        i === n - 1 && options.sosAfterSeconds !== null && n >= 3
          ? "sos"
          : i < leavers
            ? "leaver"
            : i < leavers + silent
              ? "silent"
              : "steady";
      return new SimPhone(g, b, this, rng(Math.floor(random() * 2 ** 31)));
    });
  }

  count(kind: string, status: string) {
    const k = (this.counts[kind] ??= {});
    k[status] = (k[status] ?? 0) + 1;
  }

  sent(points: number) {
    this.batches++;
    this.points += points;
  }

  error(message: string) {
    this.errors++;
    if (message !== this.lastError) this.options.log(`! ${message}`);
    this.lastError = message;
  }

  /** Starts every phone; sign-ins are spread so at most `concurrency` happen together. */
  async start() {
    const signal = this.controller.signal;
    for (let i = 0; i < this.phones.length && !signal.aborted; i += this.options.concurrency) {
      const wave = this.phones.slice(i, i + this.options.concurrency);
      const started = wave.map((p) => p.run(signal));
      this.running.push(...started);
      // Wait until this wave has signed in before the next one starts.
      while (!signal.aborted && wave.some((p) => p.state === "signing_in")) {
        await sleep(50, signal);
      }
    }
  }

  stats(): LiveStats {
    const phones = {
      signing_in: 0,
      waiting: 0,
      tracking: 0,
      silent: 0,
      done: 0,
      failed: 0,
    } satisfies Record<PhoneState, number>;
    for (const p of this.phones) phones[p.state]++;
    return {
      phones,
      clockIns: { ...this.counts.clockIn },
      batches: this.batches,
      points: this.points,
      sos: Object.values(this.counts.sos ?? {}).reduce((a, b) => a + b, 0),
      errors: this.errors,
      lastError: this.lastError,
    };
  }

  /** Stops every phone; with `clockOut`, the ones on duty send their last points and clock out. */
  async stop(clockOut: boolean) {
    this.controller.abort();
    await Promise.all(this.running);
    if (!clockOut) return;
    const on = this.phones.filter((p) => p.state === "tracking");
    for (let i = 0; i < on.length; i += this.options.concurrency) {
      await Promise.all(
        on
          .slice(i, i + this.options.concurrency)
          .map((p) => p.clockOut().catch((e: unknown) => this.error(errText(e)))),
      );
    }
  }
}
