/**
 * What a guard phone does, for k6 (SPEC §3, §9.3, §13): sign in with the device + PIN, read today's
 * shift, clock in, and send signed location batches and patrol ticks.
 *
 * Signing is the same as the app: ECDSA P-256 / SHA-256 over the exact UTF-8 bytes of the payload,
 * DER signature in base64. k6's WebCrypto gives the raw r||s form, so it is wrapped in DER here.
 * The private keys come from the git-ignored `.sim/demo-keys.json` that `pnpm db:seed` writes.
 */
import http from "k6/http";
import { b64decode, b64encode } from "k6/encoding";

export const API = (__ENV.API_URL || "http://localhost:4000").replace(/\/$/, "");
export const APP_VERSION = __ENV.APP_VERSION || "9.9.9";

/** Plain UUID v4 (k6 has crypto.getRandomValues). */
export function uuid() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function utf8(s) {
  const out = [];
  for (const ch of s) {
    let c = ch.codePointAt(0);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else
      out.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 63),
        0x80 | ((c >> 6) & 63),
        0x80 | (c & 63),
      );
  }
  return new Uint8Array(out).buffer;
}

/** Raw 64-byte r||s → DER SEQUENCE { INTEGER r, INTEGER s }. */
function rawToDer(raw) {
  const b = new Uint8Array(raw);
  const int = (x) => {
    let i = 0;
    while (i < x.length - 1 && x[i] === 0) i++;
    let v = Array.from(x.slice(i));
    if (v[0] & 0x80) v = [0, ...v];
    return [0x02, v.length, ...v];
  };
  const body = [...int(b.slice(0, 32)), ...int(b.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]).buffer;
}

export async function importKey(pem) {
  const der = b64decode(pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""), "std");
  return crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
  ]);
}

export async function sign(key, payload) {
  const raw = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(payload));
  return b64encode(rawToDer(raw), "std");
}

/** Guards whose seeded shift is on now (the demo seeds day 07–19 and night 19–07, UTC). */
export function onShiftNow(keys) {
  const h = new Date().getUTCHours();
  const now = h >= 7 && h < 19 ? "day" : "night";
  return keys.guards.filter((g) => (g.shift || now) === now);
}

/** The site centre, or the centroid of the boundary's outer ring (inside the demo's square sites). */
function centre(card) {
  if (card.site.center) return { lon: card.site.center[0], lat: card.site.center[1] }; // [lon, lat]
  const ring = card.site.boundary.coordinates[0];
  let lat = 0;
  let lon = 0;
  for (const [x, y] of ring) {
    lon += x;
    lat += y;
  }
  return { lat: lat / ring.length, lon: lon / ring.length };
}

/**
 * One phone. `ready()` signs in, finds the shift that is on now and clocks in if needed; the clock-in
 * request is tagged `clock_in` so its time is measured on its own.
 */
export class Phone {
  constructor(keys, guard) {
    this.keys = keys;
    this.guard = guard;
    this.bootId = `k6-${uuid().slice(0, 8)}`;
    this.bootAt = Date.now() - 3_600_000; // "switched on an hour ago"
    this.token = null;
    this.card = null;
    this.key = null;
  }

  elapsed() {
    return Date.now() - this.bootAt;
  }

  headers() {
    return {
      "content-type": "application/json",
      accept: "application/json",
      "x-app-version": APP_VERSION,
      ...(this.token && { authorization: `Bearer ${this.token}` }),
    };
  }

  call(method, path, body, name) {
    return http.request(method, `${API}${path}`, body === undefined ? null : JSON.stringify(body), {
      headers: this.headers(),
      tags: { name },
    });
  }

  /** Returns true when the guard is on duty and can send points; false if no shift is on now. */
  async ready() {
    if (this.card) return true;
    this.key = this.key || (await importKey(this.guard.privateKey));
    const login = this.call(
      "POST",
      "/v1/auth/guard/login",
      { tenantId: this.keys.tenantId, deviceId: this.guard.deviceId, pin: this.keys.pin },
      "guard_login",
    );
    if (login.status !== 200) throw new Error(`guard login ${login.status}: ${login.body}`);
    this.token = login.json("accessToken");
    const today = this.call("GET", "/v1/me/today", undefined, "me_today").json();
    const c = today && today.current;
    const now = Date.now();
    if (!c || c.clockedOutAt || Date.parse(c.startAt) > now || Date.parse(c.endAt) <= now) {
      return false;
    }
    this.card = c;
    this.pos = centre(c);
    if (!c.clockedInAt) {
      const r = await this.event("CLOCK_IN", null, "clock_in");
      if (r.status !== 200) throw new Error(`clock-in ${r.status}: ${r.body}`);
    }
    return true;
  }

  /** A small random step around the site centre (≈ ±15 m): inside the boundary. */
  wander() {
    return {
      lat: this.pos.lat + (Math.random() - 0.5) * 0.00027,
      lon: this.pos.lon + (Math.random() - 0.5) * 0.00027,
    };
  }

  async event(type, extra, name) {
    const p = this.wander();
    const body = {
      v: 1,
      id: uuid(),
      type,
      deviceId: this.guard.deviceId,
      assignmentId: this.card.assignmentId,
      clientTime: new Date().toISOString(),
      clock: { bootId: this.bootId, elapsedMs: this.elapsed() },
      location: { lat: p.lat, lon: p.lon, accuracyM: 8, fixTime: Date.now(), mocked: false },
      selfie: null,
      offline: false,
      appVersion: APP_VERSION,
      qr: null,
      ...extra,
    };
    const payload = JSON.stringify(body);
    return this.call(
      "POST",
      "/v1/me/clock",
      {
        clock: { bootId: this.bootId, elapsedMs: this.elapsed() },
        events: [{ payload, signature: await sign(this.key, payload) }],
      },
      name,
    );
  }

  patrolTick() {
    return this.event(
      "PATROL",
      {
        patrol: {
          slotHint: null,
          issues: [],
          note: null,
          checkpoints: [],
          photo: null,
          voice: null,
        },
      },
      "patrol_tick",
    );
  }

  /** One upload of `n` fixes taken over the last few seconds (the newest is "now"). */
  async pings(n) {
    const end = this.elapsed();
    const points = [];
    for (let i = n - 1; i >= 0; i--) {
      const p = this.wander();
      points.push({
        elapsedMs: end - i * 1000,
        lat: p.lat,
        lon: p.lon,
        accuracyM: 6 + Math.random() * 8,
        speed: 0.8,
        battery: 80,
        mocked: false,
      });
    }
    const body = {
      v: 1,
      id: uuid(),
      deviceId: this.guard.deviceId,
      assignmentId: this.card.assignmentId,
      bootId: this.bootId,
      clock: { bootId: this.bootId, elapsedMs: this.elapsed() },
      points,
      appVersion: APP_VERSION,
    };
    const payload = JSON.stringify(body);
    return this.call(
      "POST",
      "/v1/me/pings",
      { payload, signature: await sign(this.key, payload) },
      "pings",
    );
  }
}
