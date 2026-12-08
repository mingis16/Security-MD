/**
 * Demo company (spec §13): ~1,000 guards with salaries, 150 sites around Freetown, a fortnight of
 * rosters (a week of history with outcomes, a week ahead), and a phone key per guard so the simulator
 * (`pnpm simulate live`) can act as every guard's phone.
 *
 * Writes through the platform connection (it creates a company). Refuses to run twice for the same
 * slug. Deterministic: the same seed number gives the same company.
 *
 * Phase 8: with `closePreviousMonth`, last month's pay is worked out and closed (payslips you can open),
 * guards get mobile-money payout details, and `clientEmail` adds a client contact for the portal.
 *
 * Phase 9: the company is on the Premium plan (no guard limit). With `billingHistory`, usage is
 * measured for the last two months (made-up numbers before the roster history starts), the invoice
 * for two months ago is sent and paid, and last month's is sent on the 1st and waits for payment.
 *
 * STUB: no clock-in / patrol / location history (those need signed phone events — the simulator makes
 * live ones).
 */
import {
  argon2 as nodeArgon2,
  createHmac,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { PHOTO_CONSENT_VERSION, TenantSettings, TRACKING_CONSENT_VERSION } from "@guardops/shared";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { withTenant } from "../client";
import {
  generateDraftInvoice,
  issueInvoice,
  measureUsage,
  recordInvoicePayment,
  writeUsage,
} from "../jobs/billing";
import { drainPayDirty, loadPayContext, lockPeriod, prevMonth } from "../jobs/pay";
import * as schema from "../schema";

export interface SeedOptions {
  guards: number;
  sites: number;
  daysBack: number;
  daysAhead: number;
  slug: string;
  ownerEmail: string;
  ownerPassword: string;
  /** PIN every demo guard signs in with. */
  pin: string;
  /** AUTH_DATA_KEY of the API (for the owner's email sign-in lookup). */
  dataKey: string;
  seed: number;
  now?: Date;
  /** Work out and close last month's pay (needs `daysBack` to reach back over it). */
  closePreviousMonth?: boolean;
  /**
   * Pool on the app role (RLS on) for closing the month. The platform role bypasses RLS, so with a
   * second demo company in the same database its pay months would be mixed in (D-115).
   */
  appPool?: pg.Pool;
  /** A client contact (portal) for the first client, with the owner's password. */
  clientEmail?: string;
  /** Phase 9: usage for the last two months and two invoices (one paid, one waiting). */
  billingHistory?: boolean;
}

export interface SimGuardKey {
  guardId: string;
  name: string;
  deviceId: string;
  siteId: string;
  /** "day" = 07:00–19:00, "night" = 19:00–07:00 (Freetown time = UTC). */
  shift: "day" | "night";
  /** PKCS#8 PEM of the phone key (demo only: lives in a git-ignored file on this computer). */
  privateKey: string;
}

export interface SeedResult {
  tenantId: string;
  ownerEmail: string;
  counts: { sites: number; guards: number; shifts: number; assignments: number };
  /** The closed pay month ("2026-11"), when asked for. */
  closedPeriod: string | null;
  clientEmail: string | null;
  /** Invoice numbers made by `billingHistory`: [paid, waiting]. */
  invoices: string[];
  sim: { tenantId: string; pin: string; guards: SimGuardKey[] };
}

/** Same Argon2id + PHC format as the API (apps/api/src/auth/crypto/passwords.ts). */
async function hashSecret(plain: string): Promise<string> {
  const salt = randomBytes(16);
  const p = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 };
  const hash = await new Promise<Buffer>((resolve, reject) =>
    nodeArgon2("argon2id", { message: plain, nonce: salt, ...p }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );
  const b64 = (b: Buffer) => b.toString("base64").replace(/=+$/, "");
  return `$argon2id$v=19$m=${p.memory},t=${p.passes},p=${p.parallelism}$${b64(salt)}$${b64(hash)}`;
}

/** Same lookup hash as the API's DataCrypto (HKDF sub-key + HMAC). */
function emailLookup(dataKey: string, email: string): Buffer {
  const key = Buffer.from(
    hkdfSync("sha256", Buffer.from(dataKey, "utf8"), "guardops", "auth-lookup-hash", 32),
  );
  return createHmac("sha256", key).update(`email:${email}`).digest();
}

/** Small deterministic random numbers (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!,
  };
}

const AREAS = [
  "Aberdeen",
  "Lumley",
  "Wilberforce",
  "Kissy",
  "Wellington",
  "Congo Cross",
  "Murray Town",
  "Brookfields",
  "Tengbeh Town",
  "Hill Station",
  "Regent",
  "Goderich",
  "Juba",
  "Calaba Town",
  "Allen Town",
  "Kingtom",
  "Cline Town",
  "Fourah Bay",
  "Signal Hill",
  "Spur Road",
] as const;
const KINDS = [
  "Bank",
  "Warehouse",
  "Embassy",
  "Hotel",
  "Clinic",
  "School",
  "Depot",
  "Office",
  "Mall",
  "Fuel Station",
  "Port Gate",
  "Residence",
] as const;
const CLIENTS = [
  "Atlantic Bank",
  "Lion Mountain Hotels",
  "Freetown Port Services",
  "Salone Telecom",
  "Peninsula Clinics",
  "Bintumani Logistics",
  "Mount Aureol Schools",
  "Sierra Fuel",
  "Cotton Tree Retail",
  "Rokel Homes",
] as const;
const FIRST = [
  "Abu",
  "Mohamed",
  "Ibrahim",
  "Alhaji",
  "Foday",
  "Sorie",
  "Musa",
  "Santigie",
  "Fatmata",
  "Mariama",
  "Aminata",
  "Isatu",
  "Hawa",
  "Kadiatu",
  "Zainab",
  "Christiana",
  "Joseph",
  "Emmanuel",
  "Augustine",
  "Mary",
  "Agnes",
  "Abdul",
  "Osman",
  "Lansana",
  "Saidu",
  "Momodu",
  "Alusine",
  "Bockarie",
] as const;
const LAST = [
  "Kamara",
  "Sesay",
  "Bangura",
  "Koroma",
  "Turay",
  "Jalloh",
  "Kanu",
  "Mansaray",
  "Fofanah",
  "Kargbo",
  "Barrie",
  "Bah",
  "Kallon",
  "Lahai",
  "Samura",
  "Fornah",
  "Tarawally",
  "Dumbuya",
  "Yillah",
] as const;

const DAY_MS = 86_400_000;

/** Slices of `n` items, `size` at a time (one INSERT … unnest per slice keeps statements small). */
function* chunks<T>(xs: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < xs.length; i += size) yield xs.slice(i, i + size);
}

export async function seedDemo(pool: pg.Pool, o: SeedOptions): Promise<SeedResult> {
  if (o.guards < 1 || o.sites < 1) throw new Error("Need at least one guard and one site.");
  // Each site has a day and a night team; a shift allows at most 20 guards.
  if (o.guards > o.sites * 40)
    throw new Error("Too many guards for the number of sites (max 40 a site).");
  const r = rng(o.seed);
  const now = o.now ?? new Date();
  const c = await pool.connect();
  try {
    const exists = await c.query("SELECT 1 FROM tenants WHERE slug = $1", [o.slug]);
    if (exists.rowCount) throw new Error(`A company with slug "${o.slug}" already exists.`);
    const [ownerHash, pinHash] = await Promise.all([
      hashSecret(o.ownerPassword),
      hashSecret(o.pin),
    ]);
    await c.query("BEGIN");

    // ── company + owner ──
    const tenantId = randomUUID();
    const settings = TenantSettings.parse({});
    await c.query(
      `INSERT INTO tenants (id, name, slug, status, plan_code, message_quota_monthly, country, timezone,
         currency, locale, branding, settings, onboarding_step, onboarding_completed_at)
       VALUES ($1, 'Demo Security (Freetown)', $2, 'active', 'premium',
         (SELECT (limits ->> 'messageQuotaMonthly')::int FROM plans WHERE code = 'premium'),
         'SL', 'Africa/Freetown', 'SLE', 'en', $3, $4, 6, now())`,
      [tenantId, o.slug, { primaryColor: "#0f766e", logoKey: null }, settings],
    );
    const ownerId = randomUUID();
    await c.query(
      `INSERT INTO users (id, tenant_id, role, full_name, email, password_hash)
       VALUES ($1, $2, 'OWNER', 'Demo Owner', $3, $4)`,
      [ownerId, tenantId, o.ownerEmail, ownerHash],
    );
    await c.query(
      `INSERT INTO auth_lookups (kind, key_hash, tenant_id, user_id) VALUES ('email', $1, $2, $3)`,
      [emailLookup(o.dataKey, o.ownerEmail), tenantId, ownerId],
    );

    // ── clients, sites (circles 60–150 m around Freetown), one post each ──
    const clientIds = CLIENTS.map(() => randomUUID());
    await c.query(
      `INSERT INTO clients (id, tenant_id, name)
       SELECT id, $2, name FROM unnest($1::uuid[], $3::text[]) AS u(id, name)`,
      [clientIds, tenantId, [...CLIENTS]],
    );
    if (o.clientEmail) {
      const clientUserId = randomUUID();
      await c.query(
        `INSERT INTO users (id, tenant_id, role, full_name, email, password_hash, client_id)
         VALUES ($1, $2, 'CLIENT_VIEWER', 'Demo Client Contact', $3, $4, $5)`,
        [clientUserId, tenantId, o.clientEmail, ownerHash, clientIds[0]],
      );
      await c.query(
        `INSERT INTO auth_lookups (kind, key_hash, tenant_id, user_id) VALUES ('email', $1, $2, $3)`,
        [emailLookup(o.dataKey, o.clientEmail), tenantId, clientUserId],
      );
    }
    const sites = Array.from({ length: o.sites }, (_, i) => ({
      id: randomUUID(),
      postId: randomUUID(),
      name: `${AREAS[i % AREAS.length]} ${r.pick(KINDS)} ${Math.floor(i / AREAS.length) + 1}`,
      clientId: clientIds[i % clientIds.length]!,
      lon: -13.28 + r.next() * 0.13,
      lat: 8.41 + r.next() * 0.07,
      radius: r.int(60, 150),
    }));
    for (const part of chunks(sites, 1000)) {
      await c.query(
        `INSERT INTO sites (id, tenant_id, client_id, name, timezone, geofence, center, radius_m)
         SELECT id, $2, client, name, 'Africa/Freetown',
                ST_Buffer(ST_SetSRID(ST_MakePoint(lon, lat), 4326)::geography, radius, 'quad_segs=8')::geometry,
                ST_SetSRID(ST_MakePoint(lon, lat), 4326), radius
         FROM unnest($1::uuid[], $3::uuid[], $4::text[], $5::float8[], $6::float8[], $7::int[])
           AS u(id, client, name, lon, lat, radius)`,
        [
          part.map((s) => s.id),
          tenantId,
          part.map((s) => s.clientId),
          part.map((s) => s.name),
          part.map((s) => s.lon),
          part.map((s) => s.lat),
          part.map((s) => s.radius),
        ],
      );
      await c.query(
        `INSERT INTO posts (id, tenant_id, site_id, name, instructions)
         SELECT p, $2, s, 'Main gate', 'Check every vehicle and visitor. Keep the gate log.'
         FROM unnest($1::uuid[], $3::uuid[]) AS u(p, s)`,
        [part.map((s) => s.postId), tenantId, part.map((s) => s.id)],
      );
    }

    // ── guards: salary, phone key (for the simulator), consents ──
    const day0 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const guards = Array.from({ length: o.guards }, (_, i) => {
      const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      return {
        id: randomUUID(),
        deviceId: randomUUID(),
        name: `${r.pick(FIRST)} ${r.pick(LAST)}`,
        badge: `DG-${String(i + 1).padStart(4, "0")}`,
        site: sites[i % sites.length]!,
        night: Math.floor(i / sites.length) % 2 === 1,
        salary: BigInt(r.int(25, 40) * 10_000), // Le 2,500–4,000 a month (minor units)
        publicKey: (keys.publicKey.export({ type: "spki", format: "der" }) as Buffer).toString(
          "base64",
        ),
        privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }) as string,
      };
    });
    for (const part of chunks(guards, 2000)) {
      await c.query(
        `INSERT INTO users (id, tenant_id, role, full_name, badge_number, pin_hash, home_site_id,
           employment_start, photo_consent_at, photo_consent_version, tracking_consent_at,
           tracking_consent_version, payout_method, payout_provider, payout_account)
         SELECT id, $2, 'GUARD', name, badge, $3, site, $4, now(), $9, now(), $5, 'mobile_money',
                CASE WHEN n % 3 = 0 THEN 'Afrimoney' ELSE 'Orange Money' END,
                CASE WHEN n % 3 = 0 THEN '030' ELSE '076' END || lpad((100000 + n)::text, 6, '0')
         FROM unnest($1::uuid[], $6::text[], $7::text[], $8::uuid[]) WITH ORDINALITY AS u(id, name, badge, site, n)`,
        [
          part.map((g) => g.id),
          tenantId,
          pinHash,
          new Date(day0.getTime() - 180 * DAY_MS).toISOString().slice(0, 10),
          TRACKING_CONSENT_VERSION,
          part.map((g) => g.name),
          part.map((g) => g.badge),
          part.map((g) => g.site.id),
          PHOTO_CONSENT_VERSION,
        ],
      );
      await c.query(
        `INSERT INTO staff_compensation (id, tenant_id, user_id, effective_from, amount_minor, currency, allowances, reason)
         SELECT gen_random_uuid(), $2, u, $3, amt, 'SLE', '[]'::jsonb, 'Demo data'
         FROM unnest($1::uuid[], $4::bigint[]) AS x(u, amt)`,
        [
          part.map((g) => g.id),
          tenantId,
          new Date(day0.getTime() - 180 * DAY_MS).toISOString().slice(0, 10),
          part.map((g) => g.salary.toString()),
        ],
      );
      await c.query(
        `INSERT INTO devices (id, tenant_id, user_id, platform, model, app_version, public_key)
         SELECT d, $2, u, 'android', 'Simulator', '1.0.0', k
         FROM unnest($1::uuid[], $3::uuid[], $4::text[]) AS x(d, u, k)`,
        [
          part.map((g) => g.deviceId),
          tenantId,
          part.map((g) => g.id),
          part.map((g) => g.publicKey),
        ],
      );
    }

    // ── rosters: day 07:00–19:00 / night 19:00–07:00 at the home site, one rest day a week ──
    const shiftRows: {
      id: string;
      site: string;
      post: string;
      start: Date;
      end: Date;
      n: number;
    }[] = [];
    const asg: {
      shift: string;
      guard: string;
      start: Date;
      end: Date;
      status: string;
      late: number | null;
    }[] = [];
    const teams = new Map<string, { g: (typeof guards)[number]; i: number }[]>();
    guards.forEach((g, i) => {
      const k = `${g.site.id}:${g.night}`;
      teams.set(k, [...(teams.get(k) ?? []), { g, i }]);
    });
    for (let d = -o.daysBack; d <= o.daysAhead; d++) {
      const date = day0.getTime() + d * DAY_MS;
      for (const s of sites) {
        for (const night of [false, true]) {
          // Each guard rests one day in seven (staggered so a site is never empty for long).
          const team = (teams.get(`${s.id}:${night}`) ?? [])
            .filter(({ i }) => (i + d + 7000) % 7 !== 0)
            .map(({ g }) => g);
          if (!team.length) continue;
          const start = new Date(date + (night ? 19 : 7) * 3600_000);
          const end = new Date(start.getTime() + 12 * 3600_000);
          const id = randomUUID();
          shiftRows.push({ id, site: s.id, post: s.postId, start, end, n: team.length });
          for (const g of team) {
            const past = end.getTime() < now.getTime();
            let status = "scheduled";
            let late: number | null = null;
            if (past) {
              const x = r.next();
              if (x < 0.9) status = "completed";
              else if (x < 0.96) {
                status = "late";
                late = r.int(5, 40);
              } else if (x < 0.99) status = "no_show";
              else status = "on_leave";
            }
            asg.push({ shift: id, guard: g.id, start, end, status, late });
          }
        }
      }
    }
    for (const part of chunks(shiftRows, 5000)) {
      await c.query(
        `INSERT INTO shifts (id, tenant_id, site_id, post_id, start_at, end_at, required_guards, created_by)
         SELECT id, $2, site, post, s, e, n, $8
         FROM unnest($1::uuid[], $3::uuid[], $4::uuid[], $5::timestamptz[], $6::timestamptz[], $7::int[])
           AS u(id, site, post, s, e, n)`,
        [
          part.map((x) => x.id),
          tenantId,
          part.map((x) => x.site),
          part.map((x) => x.post),
          part.map((x) => x.start.toISOString()),
          part.map((x) => x.end.toISOString()),
          part.map((x) => x.n),
          ownerId,
        ],
      );
    }
    for (const part of chunks(asg, 5000)) {
      await c.query(
        `INSERT INTO shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at, status,
           source, late_minutes, created_by)
         SELECT gen_random_uuid(), $2, sh, g, s, e, st, 'manual', lm, $8
         FROM unnest($1::uuid[], $3::uuid[], $4::timestamptz[], $5::timestamptz[], $6::text[], $7::int[])
           AS u(sh, g, s, e, st, lm)`,
        [
          part.map((x) => x.shift),
          tenantId,
          part.map((x) => x.guard),
          part.map((x) => x.start.toISOString()),
          part.map((x) => x.end.toISOString()),
          part.map((x) => x.status),
          part.map((x) => x.late),
          ownerId,
        ],
      );
    }
    await c.query(
      `INSERT INTO audit_logs (id, tenant_id, actor_type, actor_name, action, data)
       VALUES ($1, $2, 'system', 'seed', 'company.demo_seeded', $3)`,
      [randomUUID(), tenantId, { guards: guards.length, sites: sites.length }],
    );
    await c.query("COMMIT");

    // ── Phase 8: last month's pay, worked out and closed ──
    let closedPeriod: string | null = null;
    if (o.closePreviousMonth) {
      const db = drizzle(o.appPool ?? pool, { schema });
      const today = { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 };
      const last = prevMonth(today);
      const lastKey = `${last.year}-${String(last.month).padStart(2, "0")}`;
      // A salary advance and a bonus, so the payslips show adjustments.
      if (guards.length >= 2) {
        await c.query(
          `INSERT INTO pay_adjustments (id, tenant_id, user_id, kind, direction, total_minor, currency,
             instalments, start_period, description, created_by)
           VALUES ($1, $3, $4, 'advance', 'deduct', 50000, 'SLE', 2, $6, 'Salary advance', $7),
                  ($2, $3, $5, 'bonus', 'add', 20000, 'SLE', 1, $6, 'Good work bonus', $7)`,
          [randomUUID(), randomUUID(), tenantId, guards[0]!.id, guards[1]!.id, lastKey, ownerId],
        );
      }
      await withTenant(db, tenantId, async (tx) => {
        for (let i = 0; i < 1000; i++) {
          const r = await drainPayDirty(tx, tenantId, now, 2000);
          if (r.months === 0) break;
        }
        const ctx = await loadPayContext(tx, tenantId);
        await lockPeriod(tx, ctx, last, ownerId, now);
      });
      closedPeriod = lastKey;
    }
    const invoices = o.billingHistory
      ? await seedBilling(pool, tenantId, guards.length, o.daysBack, now)
      : [];
    return {
      closedPeriod,
      invoices,
      clientEmail: o.clientEmail ?? null,
      tenantId,
      ownerEmail: o.ownerEmail,
      counts: {
        sites: sites.length,
        guards: guards.length,
        shifts: shiftRows.length,
        assignments: asg.length,
      },
      sim: {
        tenantId,
        pin: o.pin,
        guards: guards.map((g) => ({
          guardId: g.id,
          name: g.name,
          deviceId: g.deviceId,
          siteId: g.site.id,
          shift: g.night ? ("night" as const) : ("day" as const),
          privateKey: g.privateKey,
        })),
      },
    };
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Phase 9 demo billing (D-099, D-100): one usage row per day from the 1st of two months ago to
 * yesterday — measured from the rosters where they exist, made up (about 90 % of guards) before that —
 * then the invoice for two months ago (sent on the 1st of last month, paid by mobile money on the
 * 10th) and last month's (sent on the 1st of this month, waiting for payment).
 */
async function seedBilling(
  pool: pg.Pool,
  tenantId: string,
  guardCount: number,
  daysBack: number,
  now: Date,
): Promise<string[]> {
  const db = drizzle(pool, { schema });
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth(); // 0-based
  const first = new Date(Date.UTC(y, m - 2, 1));
  const today = new Date(Date.UTC(y, m, now.getUTCDate()));
  const historyFrom = new Date(today.getTime() - daysBack * 86_400_000);
  await withTenant(db, tenantId, async (tx) => {
    for (let d = first; d < today; d = new Date(d.getTime() + 86_400_000)) {
      const date = isoDay(d);
      const u = await measureUsage(tx, tenantId, date);
      const madeUp = d < historyFrom && u.activeGuards === 0;
      await writeUsage(tx, tenantId, {
        ...u,
        activeGuards: madeUp ? Math.floor(guardCount * 0.9) + (d.getUTCDate() % 5) : u.activeGuards,
        storageBytes: null,
      });
    }
  });
  const numbers: string[] = [];
  const at = (yy: number, mm0: number, day: number, h = 9) => new Date(Date.UTC(yy, mm0, day, h));
  await db.transaction(async (tx) => {
    const twoAgo = new Date(Date.UTC(y, m - 2, 1));
    const old = await generateDraftInvoice(
      tx,
      tenantId,
      twoAgo.getUTCFullYear(),
      twoAgo.getUTCMonth() + 1,
    );
    if (old?.status === "draft" && !old.problem) {
      const sent = await issueInvoice(tx, old.id, at(y, m - 1, 1));
      const paidOn = at(y, m - 1, 10);
      await recordInvoicePayment(
        tx,
        {
          invoiceId: sent.id,
          amountMinor: BigInt(sent.totalMinor),
          method: "mobile_money",
          reference: `OM-DEMO-${pad2(twoAgo.getUTCMonth() + 1)}${twoAgo.getUTCFullYear()}`,
          paidOn: isoDay(paidOn),
          note: "Demo payment",
        },
        paidOn < now ? paidOn : now,
      );
      numbers.push(sent.number!);
    }
    const one = new Date(Date.UTC(y, m - 1, 1));
    const last = await generateDraftInvoice(
      tx,
      tenantId,
      one.getUTCFullYear(),
      one.getUTCMonth() + 1,
    );
    if (last?.status === "draft" && !last.problem) {
      const sendAt = at(y, m, 1);
      const sent = await issueInvoice(tx, last.id, sendAt < now ? sendAt : now);
      numbers.push(sent.number!);
    }
  });
  return numbers;
}
