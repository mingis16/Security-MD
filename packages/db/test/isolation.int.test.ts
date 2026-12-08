/**
 * Tenant isolation suite (spec §7): "For every tenant table, try cross-tenant SELECT/INSERT/UPDATE/DELETE.
 * Every attempt must fail. The suite runs in CI and is never skipped."
 *
 * It DISCOVERS tables from the live schema, so a new table without RLS — or without a fixture here —
 * fails this suite. To add a tenant table: add a fixture below. To add a non-tenant table: add it to
 * NON_TENANT_TABLES (src/schema) with a written reason.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../src/client";
import { NON_TENANT_TABLES } from "../src/schema";
import { asTenant, hasDocker, startTestDb, type TestDb } from "./support/pg";

interface Deps {
  tenantId: string;
  userId: string;
  deviceId: string;
}

/** One valid row per tenant table, for a given tenant. */
type Fixture = (d: Deps) => { sql: string; params: unknown[]; id: string };

const FIXTURES: Record<string, Fixture> = {
  users: (d) => {
    const id = newId();
    return {
      id,
      sql: "insert into users (id, tenant_id, role, full_name) values ($1, $2, 'SUPERVISOR', 'Fixture User')",
      params: [id, d.tenantId],
    };
  },
  devices: (d) => {
    const id = newId();
    // A second active device per user is not allowed, so fixtures bind a fresh guard each time.
    return {
      id,
      sql: `with g as (insert into users (id, tenant_id, role, full_name) values ($3, $2, 'GUARD', 'Fixture Guard') returning id)
            insert into devices (id, tenant_id, user_id, platform) select $1, $2, g.id, 'android' from g`,
      params: [id, d.tenantId, newId()],
    };
  },
  sessions: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into sessions (id, tenant_id, user_id, kind, token_hash, expires_at)
            values ($1, $2, $3, 'web', '\\x00', now() + interval '1 day')`,
      params: [id, d.tenantId, d.userId],
    };
  },
  invitations: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into invitations (id, tenant_id, email, full_name, role, token_hash, expires_at)
            values ($1, $2, $3, 'Fixture Invite', 'SUPERVISOR', '\\x00', now() + interval '1 day')`,
      params: [id, d.tenantId, `${id}@example.com`],
    };
  },
  audit_logs: (d) => {
    const id = newId();
    return {
      id,
      sql: "insert into audit_logs (id, tenant_id, actor_type, action) values ($1, $2, 'system', 'fixture')",
      params: [id, d.tenantId],
    };
  },

  // ── Phase 2 ── (parents are created in the same statement, so each fixture stands alone)
  clients: (d) => {
    const id = newId();
    return {
      id,
      sql: "insert into clients (id, tenant_id, name) values ($1, $2, 'Fixture Client')",
      params: [id, d.tenantId],
    };
  },
  sites: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$1", "$2")})`,
      params: [id, d.tenantId],
    };
  },
  posts: (d) => {
    const id = newId();
    return {
      id,
      sql: `with s as (insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$3", "$2")}) returning id)
            insert into posts (id, tenant_id, site_id, name) select $1, $2, s.id, 'Fixture Post' from s`,
      params: [id, d.tenantId, newId()],
    };
  },
  checkpoints: (d) => {
    const id = newId();
    return {
      id,
      sql: `with s as (insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$3", "$2")}) returning id),
                 p as (insert into posts (id, tenant_id, site_id, name) select $4, $2, s.id, 'Fixture Post' from s returning id)
            insert into checkpoints (id, tenant_id, post_id, label, tag_uid, secret_enc)
            select $1, $2, p.id, 'Gate', $5, 'enc' from p`,
      params: [id, d.tenantId, newId(), newId(), tagUid()],
    };
  },
  user_site_scopes: (d) => {
    const id = newId();
    return {
      id,
      sql: `with s as (insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$3", "$2")}) returning id)
            insert into user_site_scopes (id, tenant_id, user_id, site_id) select $1, $2, $4, s.id from s`,
      params: [id, d.tenantId, newId(), d.userId],
    };
  },
  staff_compensation: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into staff_compensation (id, tenant_id, user_id, effective_from, amount_minor, currency)
            values ($1, $2, $3, '2026-12-01', 300000, 'SLE')`,
      params: [id, d.tenantId, d.userId],
    };
  },
  roster_templates: (d) => {
    const id = newId();
    return {
      id,
      sql: `with s as (insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$3", "$2")}) returning id)
            insert into roster_templates (id, tenant_id, site_id, name, start_time, duration_minutes, rule, active_from)
            select $1, $2, s.id, 'Day', '06:00', 720, '{"kind":"daily"}', '2026-12-01' from s`,
      params: [id, d.tenantId, newId()],
    };
  },
  shifts: (d) => {
    const id = newId();
    return {
      id,
      sql: `with s as (insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$3", "$2")}) returning id)
            insert into shifts (id, tenant_id, site_id, start_at, end_at)
            select $1, $2, s.id, now(), now() + interval '12 hours' from s`,
      params: [id, d.tenantId, newId()],
    };
  },
  shift_assignments: (d) => {
    const id = newId();
    // A fresh guard each time, so the "no overlapping shifts" rule never trips between fixtures.
    return {
      id,
      sql: `with s as (insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$3", "$2")}) returning id),
                 sh as (insert into shifts (id, tenant_id, site_id, start_at, end_at)
                        select $4, $2, s.id, now(), now() + interval '12 hours' from s returning id, start_at, end_at),
                 g as (insert into users (id, tenant_id, role, full_name) values ($5, $2, 'GUARD', 'Fixture Guard') returning id)
            insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at)
            select $1, $2, sh.id, g.id, sh.start_at, sh.end_at from sh, g`,
      params: [id, d.tenantId, newId(), newId(), newId()],
    };
  },
  import_jobs: (d) => {
    const id = newId();
    return {
      id,
      sql: "insert into import_jobs (id, tenant_id, file_name) values ($1, $2, 'staff.csv')",
      params: [id, d.tenantId],
    };
  },
  // ── Phase 3 ──
  attendance_events: (d) => {
    const id = newId();
    // Its own guard + device in the same statement, so a cross-tenant attempt fails on RLS, not on a lookup.
    return {
      id,
      sql: `with g as (insert into users (id, tenant_id, role, full_name) values ($3, $2, 'GUARD', 'Fixture Guard') returning id),
                 dv as (insert into devices (id, tenant_id, user_id, platform) select $4, $2, g.id, 'android' from g returning id, user_id)
            insert into attendance_events (id, tenant_id, guard_id, device_id, type, trusted_time, time_source,
              signature_valid, verification_score, decision, payload, signature)
            select $1, $2, dv.user_id, dv.id, 'CLOCK_IN', now(), 'server', true, 100, 'accepted', '{}', 'sig' from dv`,
      params: [id, d.tenantId, newId(), newId()],
    };
  },
  device_time_anchors: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into device_time_anchors (id, tenant_id, device_id, boot_id, elapsed_ms, server_time)
            values ($1, $2, $3, $4, 1000, now())`,
      params: [id, d.tenantId, d.deviceId, `boot-${id}`],
    };
  },
  // ── Phase 4 ──
  attendance_reviews: (d) => {
    const id = newId();
    // Its own guard, device and event in the same statement (so cross-tenant fails on RLS).
    return {
      id,
      sql: `with g as (insert into users (id, tenant_id, role, full_name) values ($3, $2, 'GUARD', 'Fixture Guard') returning id),
                 dv as (insert into devices (id, tenant_id, user_id, platform) select $4, $2, g.id, 'android' from g returning id, user_id),
                 ev as (insert into attendance_events (id, tenant_id, guard_id, device_id, type, trusted_time, time_source,
                          signature_valid, verification_score, decision, payload, signature)
                        select $5, $2, dv.user_id, dv.id, 'CLOCK_IN', now(), 'server', true, 80, 'flagged', '{}', 'sig' from dv
                        returning id, guard_id)
            insert into attendance_reviews (id, tenant_id, event_id, reviewer_id, outcome)
            select $1, $2, ev.id, ev.guard_id, 'approved' from ev`,
      params: [id, d.tenantId, newId(), newId(), newId()],
    };
  },
  attendance_overrides: (d) => {
    const id = newId();
    return {
      id,
      sql: `with s as (insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$3", "$2")}) returning id),
                 sh as (insert into shifts (id, tenant_id, site_id, start_at, end_at)
                        select $4, $2, s.id, now(), now() + interval '12 hours' from s returning id, start_at, end_at),
                 g as (insert into users (id, tenant_id, role, full_name) values ($5, $2, 'GUARD', 'Fixture Guard') returning id),
                 a as (insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at)
                       select $6, $2, sh.id, g.id, sh.start_at, sh.end_at from sh, g returning id, guard_id)
            insert into attendance_overrides (id, tenant_id, assignment_id, guard_id, kind, corrected_time, reason, created_by)
            select $1, $2, a.id, a.guard_id, 'set_in', now(), 'Fixture correction', a.guard_id from a`,
      params: [id, d.tenantId, newId(), newId(), newId(), newId()],
    };
  },
  // ── Phase 5 ──
  patrol_status: (d) => {
    const id = newId(); // = assignment_id (the key of this table)
    return {
      id,
      sql: `with s as (insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$3", "$2")}) returning id),
                 sh as (insert into shifts (id, tenant_id, site_id, start_at, end_at)
                        select $4, $2, s.id, now(), now() + interval '12 hours' from s returning id, site_id, start_at, end_at),
                 g as (insert into users (id, tenant_id, role, full_name) values ($5, $2, 'GUARD', 'Fixture Guard') returning id),
                 a as (insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at)
                       select $1, $2, sh.id, g.id, sh.start_at, sh.end_at from sh, g returning id, guard_id)
            insert into patrol_status (assignment_id, tenant_id, guard_id, site_id, start_at, end_at, interval_min,
                                       early_min, grace_min, mode, note_rule, alert_after, slot_count)
            select a.id, $2, a.guard_id, sh.site_id, sh.start_at, sh.end_at, 30, 5, 10, 'tick', 'optional', 2, 23
            from a, sh`,
      params: [id, d.tenantId, newId(), newId(), newId()],
    };
  },
  patrol_logs: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into patrol_logs (time, id, tenant_id, guard_id, device_id, status, decision, time_source,
                                     received_at, verification_score, payload, signature)
            values (now(), $1, $2, $3, $4, 'ON_TIME', 'accepted', 'server', now(), 100, '{}', 'sig')`,
      params: [id, d.tenantId, d.userId, d.deviceId],
    };
  },
  alerts: (d) => {
    const id = newId();
    return {
      id,
      sql: "insert into alerts (id, tenant_id, kind, priority) values ($1, $2, 'patrol_missed', 'low')",
      params: [id, d.tenantId],
    };
  },
  job_cursors: (d) => {
    const id = newId();
    return {
      id,
      sql: "insert into job_cursors (id, tenant_id, name, position) values ($1, $2, $3, now())",
      params: [id, d.tenantId, `fixture.${id.slice(-12)}`],
    };
  },
  // ── Phase 6 ──
  shift_presence: (d) => {
    const id = newId(); // = assignment_id (the key of this table)
    return {
      id,
      sql: `with s as (insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$3", "$2")}) returning id),
                 sh as (insert into shifts (id, tenant_id, site_id, start_at, end_at)
                        select $4, $2, s.id, now(), now() + interval '12 hours' from s returning id, site_id, start_at, end_at),
                 g as (insert into users (id, tenant_id, role, full_name) values ($5, $2, 'GUARD', 'Fixture Guard') returning id),
                 a as (insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at)
                       select $1, $2, sh.id, g.id, sh.start_at, sh.end_at from sh, g returning id, guard_id)
            insert into shift_presence (assignment_id, tenant_id, guard_id, site_id, start_at, end_at, clocked_in_at,
                                        grace_min, lost_min, buffer_m, upload_s)
            select a.id, $2, a.guard_id, sh.site_id, sh.start_at, sh.end_at, now(), 5, 10, 100, 120 from a, sh`,
      params: [id, d.tenantId, newId(), newId(), newId()],
    };
  },
  location_pings: (d) => {
    const id = newId(); // = batch_id
    return {
      id,
      sql: `insert into location_pings (time, tenant_id, guard_id, assignment_id, batch_id, seq, point, accuracy_m, received_at)
            values (now(), $2, $3, $4, $1, 0, ST_SetSRID(ST_MakePoint(-13.2305, 8.4655), 4326), 10, now())`,
      params: [id, d.tenantId, d.userId, newId()],
    };
  },
  presence_events: (d) => {
    const id = newId();
    return {
      id,
      sql: `with s as (insert into sites ${SITE_COLUMNS} values (${SITE_VALUES("$3", "$2")}) returning id),
                 sh as (insert into shifts (id, tenant_id, site_id, start_at, end_at)
                        select $4, $2, s.id, now(), now() + interval '12 hours' from s returning id, site_id, start_at, end_at),
                 g as (insert into users (id, tenant_id, role, full_name) values ($5, $2, 'GUARD', 'Fixture Guard') returning id),
                 a as (insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at)
                       select $6, $2, sh.id, g.id, sh.start_at, sh.end_at from sh, g returning id, guard_id)
            insert into presence_events (id, tenant_id, assignment_id, guard_id, site_id, type, at)
            select $1, $2, a.id, a.guard_id, sh.site_id, 'ZONE_EXIT', now() from a, sh`,
      params: [id, d.tenantId, newId(), newId(), newId(), newId()],
    };
  },
  notifications_log: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into notifications_log (id, tenant_id, user_id, channel, template, dedup_key)
            values ($1, $2, $3, 'email', 'test', $4)`,
      params: [id, d.tenantId, d.userId, `fixture:${id}`],
    };
  },
  web_push_subscriptions: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into web_push_subscriptions (id, tenant_id, user_id, endpoint, p256dh, auth)
            values ($1, $2, $3, $4, 'p256dh-fixture-key', 'auth-key')`,
      params: [id, d.tenantId, d.userId, `https://push.example.test/${id}`],
    };
  },
  leave_entries: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into leave_entries (id, tenant_id, user_id, start_date, end_date, kind, paid)
            values ($1, $2, $3, '2026-11-02', '2026-11-03', 'annual', true)`,
      params: [id, d.tenantId, d.userId],
    };
  },
  public_holidays: (d) => {
    const id = newId();
    // A different day each time (unique per company and date).
    const day = new Date(Date.UTC(2030, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000);
    return {
      id,
      sql: `insert into public_holidays (id, tenant_id, date, name) values ($1, $2, $3, 'Fixture Day')`,
      params: [id, d.tenantId, day.toISOString().slice(0, 10)],
    };
  },
  pay_adjustments: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into pay_adjustments (id, tenant_id, user_id, kind, direction, total_minor, currency, start_period, description)
            values ($1, $2, $3, 'bonus', 'add', 1000, 'SLE', '2026-11', 'Fixture')`,
      params: [id, d.tenantId, d.userId],
    };
  },
  pay_waivers: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into pay_waivers (id, tenant_id, assignment_id, user_id, rule, reason)
            values ($1, $2, $3, $4, 'late', 'Fixture reason')`,
      params: [id, d.tenantId, newId(), d.userId],
    };
  },
  pay_periods: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into pay_periods (id, tenant_id, year, month, currency) values ($1, $2, $3, $4, 'SLE')`,
      params: [
        id,
        d.tenantId,
        2100 + Math.floor(Math.random() * 33),
        1 + Math.floor(Math.random() * 12),
      ],
    };
  },
  pay_running_totals: (d) => {
    const id = newId(); // the key is the (fresh) guard's id
    return {
      id,
      sql: `with g as (insert into users (id, tenant_id, role, full_name) values ($1, $2, 'GUARD', 'Fixture Guard') returning id)
            insert into pay_running_totals (tenant_id, user_id, year, month, currency) select $2, g.id, 2026, 11, 'SLE' from g`,
      params: [id, d.tenantId],
    };
  },
  pay_dirty: (d) => {
    const id = newId();
    return {
      id,
      sql: `with g as (insert into users (id, tenant_id, role, full_name) values ($1, $2, 'GUARD', 'Fixture Guard') returning id)
            insert into pay_dirty (tenant_id, user_id, year, month) select $2, g.id, 2026, 11 from g`,
      params: [id, d.tenantId],
    };
  },
  payslips: (d) => {
    const id = newId();
    return {
      id,
      sql: `with p as (insert into pay_periods (id, tenant_id, year, month, currency) values ($3, $2, $4, $5, 'SLE') returning id)
            insert into payslips (id, tenant_id, period_id, user_id, currency, base_minor, added_minor, taken_off_minor,
                                  gross_minor, net_minor, summary, daily_wages, rules, staff)
            select $1, $2, p.id, $6, 'SLE', 0, 0, 0, 0, 0, '{}', '[]', '{}', '{}' from p`,
      params: [
        id,
        d.tenantId,
        newId(),
        2133 + Math.floor(Math.random() * 33),
        1 + Math.floor(Math.random() * 12),
        d.userId,
      ],
    };
  },
  payroll_lines: (d) => {
    const id = newId();
    return {
      id,
      sql: `with p as (insert into pay_periods (id, tenant_id, year, month, currency) values ($3, $2, $4, $5, 'SLE') returning id),
                 s as (insert into payslips (id, tenant_id, period_id, user_id, currency, base_minor, added_minor, taken_off_minor,
                                             gross_minor, net_minor, summary, daily_wages, rules, staff)
                       select $6, $2, p.id, $7, 'SLE', 0, 0, 0, 0, 0, '{}', '[]', '{}', '{}' from p returning id, period_id)
            insert into payroll_lines (id, tenant_id, period_id, payslip_id, user_id, code, amount_minor, quantity)
            select $1, $2, s.period_id, s.id, $7, 'SALARY', 0, 1 from s`,
      params: [
        id,
        d.tenantId,
        newId(),
        2166 + Math.floor(Math.random() * 33),
        1 + Math.floor(Math.random() * 12),
        newId(),
        d.userId,
      ],
    };
  },
  pay_questions: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into pay_questions (id, tenant_id, user_id, period, message) values ($1, $2, $3, '2026-11', 'Fixture?')`,
      params: [id, d.tenantId, d.userId],
    };
  },

  // ── Phase 9 ──
  usage_daily: (d) => {
    const date = nextFixtureDate();
    return {
      id: date,
      sql: `insert into usage_daily (tenant_id, date, active_guards, guard_accounts, sites, messages, status, plan_code, billable)
            values ($2, $1, 3, 4, 1, 0, 'active', 'standard', true)`,
      params: [date, d.tenantId],
    };
  },
  integrity_seals: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into integrity_seals (id, tenant_id, kind, day, row_count, digest)
            values ($1, $2, 'audit', $3, 1, repeat('a', 64))`,
      params: [id, d.tenantId, nextFixtureDate()],
    };
  },
  invoices: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into invoices (id, tenant_id, year, month, currency, plan_code, total_minor)
            values ($1, $2, $3, $4, 'SLE', 'standard', 0)`,
      params: [
        id,
        d.tenantId,
        2100 + Math.floor(Math.random() * 99),
        1 + Math.floor(Math.random() * 12),
      ],
    };
  },
  invoice_payments: (d) => {
    const id = newId();
    return {
      id,
      sql: `with i as (insert into invoices (id, tenant_id, year, month, currency, plan_code, total_minor)
                       values ($3, $2, $4, $5, 'SLE', 'standard', 100) returning id)
            insert into invoice_payments (id, tenant_id, invoice_id, amount_minor, method, reference, paid_on)
            select $1, $2, i.id, 100, 'bank', 'FIXTURE-REF', '2026-12-01' from i`,
      params: [
        id,
        d.tenantId,
        newId(),
        2000 + Math.floor(Math.random() * 99),
        1 + Math.floor(Math.random() * 12),
      ],
    };
  },
  impersonation_sessions: (d) => {
    const id = newId();
    return {
      id,
      sql: `insert into impersonation_sessions (id, tenant_id, platform_user_id, platform_user_name, reason, as_user_id, expires_at)
            values ($1, $2, $3, 'Fixture Support', 'Fixture support reason', $4, now() + interval '30 minutes')`,
      params: [id, d.tenantId, newId(), d.userId],
    };
  },
};

let fixtureDay = 0;
/** A different date per usage_daily fixture, so key lookups never match two rows. */
function nextFixtureDate(): string {
  fixtureDay += 1;
  return new Date(Date.UTC(2030, 0, 1) + fixtureDay * 86_400_000).toISOString().slice(0, 10);
}

/** Tables whose key column isn't called `id`. */
const KEY_COLUMN: Record<string, string> = {
  patrol_status: "assignment_id",
  shift_presence: "assignment_id",
  location_pings: "batch_id",
  pay_running_totals: "user_id",
  pay_dirty: "user_id",
  usage_daily: "date",
};
const keyOf = (table: string) => KEY_COLUMN[table] ?? "id";

const SITE_COLUMNS = "(id, tenant_id, name, timezone, geofence, center)";
/** A ~110 m square in Freetown. */
const SITE_VALUES = (id: string, tenant: string) =>
  `${id}, ${tenant}, 'Fixture Site', 'Africa/Freetown',
   ST_GeomFromText('POLYGON((-13.231 8.465, -13.230 8.465, -13.230 8.466, -13.231 8.466, -13.231 8.465))', 4326),
   ST_SetSRID(ST_MakePoint(-13.2305, 8.4655), 4326)`;

function tagUid(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  return Array.from({ length: 16 }, () => alphabet[Math.floor(Math.random() * 32)]).join("");
}

describe.skipIf(!hasDocker)("tenant isolation (every table)", () => {
  let db: TestDb;
  let app: pg.Client;
  let A: Deps;
  let B: Deps;
  let tenantTables: string[] = [];

  async function makeTenant(name: string): Promise<Deps> {
    const tenantId = newId();
    const userId = newId();
    const guardId = newId();
    const deviceId = newId();
    await db.admin.query(
      `insert into tenants (id, name, slug, country, timezone, currency) values ($1, $2, $3, 'SL', 'Africa/Freetown', 'SLE')`,
      [tenantId, name, `${name.toLowerCase()}-${tenantId.slice(-6)}`],
    );
    await db.admin.query(
      `insert into users (id, tenant_id, role, full_name) values ($1, $2, 'OWNER', 'Owner'), ($3, $2, 'GUARD', 'Guard')`,
      [userId, tenantId, guardId],
    );
    await db.admin.query(
      `insert into devices (id, tenant_id, user_id, platform) values ($1, $2, $3, 'android')`,
      [deviceId, tenantId, guardId],
    );
    return { tenantId, userId, deviceId };
  }

  beforeAll(async () => {
    db = await startTestDb();
    app = new pg.Client({ connectionString: db.appUrl });
    await app.connect();
    A = await makeTenant("Alpha");
    B = await makeTenant("Bravo");
    const { rows } = await db.admin.query<{ table_name: string }>(`
      select c.relname as table_name
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
        and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
      order by 1`);
    tenantTables = rows.map((r) => r.table_name).filter((t) => !(t in NON_TENANT_TABLES));
  }, 600_000);

  afterAll(async () => {
    await app?.end();
    await db?.stop();
  });

  it("has a fixture for every tenant table (new tables must join this suite)", () => {
    expect(tenantTables.length).toBeGreaterThan(0);
    expect(tenantTables.sort()).toEqual(Object.keys(FIXTURES).sort());
  });

  it("every tenant table has tenant_id NOT NULL, forced RLS and the standard policy", async () => {
    for (const table of tenantTables) {
      const col = await db.admin.query(
        `select is_nullable from information_schema.columns where table_name = $1 and column_name = 'tenant_id'`,
        [table],
      );
      expect(col.rows[0]?.is_nullable, `${table}.tenant_id`).toBe("NO");
      const rls = await db.admin.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `select relrowsecurity, relforcerowsecurity from pg_class where oid = $1::regclass`,
        [table],
      );
      expect(rls.rows[0], `${table} RLS`).toEqual({
        relrowsecurity: true,
        relforcerowsecurity: true,
      });
      const pol = await db.admin.query(
        `select 1 from pg_policies where tablename = $1 and policyname = 'tenant_isolation'`,
        [table],
      );
      expect(pol.rowCount, `${table} policy`).toBe(1);
    }
  });

  it("every secondary index on a tenant table leads with tenant_id", async () => {
    const { rows } = await db.admin.query<{ table: string; index: string; first_col: string }>(
      `
      select t.relname as table, i.relname as index, a.attname as first_col
      from pg_index x
      join pg_class t on t.oid = x.indrelid
      join pg_class i on i.oid = x.indexrelid
      join pg_attribute a on a.attrelid = t.oid and a.attnum = x.indkey[0]
      where t.relname = any($1) and not x.indisprimary`,
      [tenantTables],
    );
    for (const r of rows) expect(r.first_col, `${r.table}.${r.index}`).toBe("tenant_id");
  });

  for (const table of Object.keys(FIXTURES)) {
    describe(table, () => {
      const key = keyOf(table);
      let rowA: string;
      let rowB: string;

      beforeAll(async () => {
        const fa = FIXTURES[table]!(A);
        await db.admin.query(fa.sql, fa.params);
        rowA = fa.id;
        const fb = FIXTURES[table]!(B);
        await db.admin.query(fb.sql, fb.params);
        rowB = fb.id;
      });

      it("tenant A can see its own row (the test is not vacuous)", async () => {
        const r = await asTenant(app, A.tenantId, () =>
          app.query(`select ${key} from ${table} where ${key} = $1`, [rowA]),
        );
        expect(r.rowCount).toBe(1);
      });

      it("cross-tenant SELECT sees nothing", async () => {
        const r = await asTenant(app, B.tenantId, () =>
          app.query(`select ${key} from ${table} where ${key} = $1`, [rowA]),
        );
        expect(r.rowCount).toBe(0);
      });

      it("no tenant context sees nothing", async () => {
        const r = await asTenant(app, null, () =>
          app.query(`select count(*)::int as n from ${table}`),
        );
        expect(r.rows[0].n).toBe(0);
      });

      it("cross-tenant INSERT is refused", async () => {
        const f = FIXTURES[table]!(A);
        await expect(asTenant(app, B.tenantId, () => app.query(f.sql, f.params))).rejects.toThrow(
          /row-level security|permission denied/,
        );
      });

      it("cross-tenant UPDATE changes nothing", async () => {
        const before = await db.admin.query(`select * from ${table} where ${key} = $1`, [rowA]);
        const attempt = asTenant(app, B.tenantId, () =>
          app.query(`update ${table} set tenant_id = tenant_id where ${key} = $1`, [rowA]),
        );
        await attempt.then(
          (r) => expect(r.rowCount).toBe(0),
          (e: Error) => expect(e.message).toMatch(/permission denied|append-only/),
        );
        const after = await db.admin.query(`select * from ${table} where ${key} = $1`, [rowA]);
        expect(after.rows).toEqual(before.rows);
      });

      it("a tenant cannot move its own row into another tenant", async () => {
        await expect(
          asTenant(app, B.tenantId, () =>
            app.query(`update ${table} set tenant_id = $1 where ${key} = $2`, [A.tenantId, rowB]),
          ),
        ).rejects.toThrow(/row-level security|permission denied|append-only/);
      });

      it("cross-tenant DELETE removes nothing", async () => {
        const attempt = asTenant(app, B.tenantId, () =>
          app.query(`delete from ${table} where ${key} = $1`, [rowA]),
        );
        await attempt.then(
          (r) => expect(r.rowCount).toBe(0),
          (e: Error) => expect(e.message).toMatch(/permission denied|append-only/),
        );
        const still = await db.admin.query(`select 1 from ${table} where ${key} = $1`, [rowA]);
        expect(still.rowCount).toBe(1);
      });
    });
  }

  describe("tenants table", () => {
    it("a tenant sees only its own company row", async () => {
      const r = await asTenant(app, B.tenantId, () => app.query("select id from tenants"));
      expect(r.rows).toEqual([{ id: B.tenantId }]);
    });

    it("the app role cannot create or delete companies", async () => {
      await expect(
        asTenant(app, B.tenantId, () =>
          app.query(
            `insert into tenants (id, name, slug, country, timezone, currency) values ($1, 'X', 'x-x', 'SL', 'Africa/Freetown', 'SLE')`,
            [B.tenantId],
          ),
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        asTenant(app, B.tenantId, () => app.query("delete from tenants")),
      ).rejects.toThrow(/permission denied/);
    });

    it("the app role cannot change status or plan, even for its own company", async () => {
      await expect(
        asTenant(app, B.tenantId, () =>
          app.query("update tenants set status = 'active' where id = $1", [B.tenantId]),
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        asTenant(app, B.tenantId, () =>
          app.query("update tenants set plan_code = 'gold' where id = $1", [B.tenantId]),
        ),
      ).rejects.toThrow(/permission denied/);
    });

    it("the app role can edit its own settings but not another company's", async () => {
      const own = await asTenant(app, B.tenantId, () =>
        app.query("update tenants set settings = '{\"x\":1}' where id = $1", [B.tenantId]),
      );
      expect(own.rowCount).toBe(1);
      const other = await asTenant(app, B.tenantId, () =>
        app.query("update tenants set settings = '{\"x\":1}' where id = $1", [A.tenantId]),
      );
      expect(other.rowCount).toBe(0);
    });
  });

  describe("non-tenant tables", () => {
    it.each(["platform_users", "platform_sessions", "platform_audit_logs"])(
      "the app role has no access to %s",
      async (table) => {
        await expect(
          asTenant(app, A.tenantId, () => app.query(`select * from ${table}`)),
        ).rejects.toThrow(/permission denied/);
      },
    );

    it("the app role can read plans but never change them, and cannot see platform_settings", async () => {
      await asTenant(app, A.tenantId, async () => {
        const r = await app.query("select code from plans order by code");
        expect(r.rows.map((x) => x.code)).toEqual(["premium", "standard", "trial"]);
      });
      await expect(
        asTenant(app, A.tenantId, () => app.query("update plans set prices = '{}'")),
      ).rejects.toThrow(/permission denied/);
      await expect(
        asTenant(app, A.tenantId, () =>
          app.query(
            "insert into plans (code, name, features, limits) values ('free', 'Free', '{}', '{}')",
          ),
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        asTenant(app, A.tenantId, () => app.query("select * from platform_settings")),
      ).rejects.toThrow(/permission denied/);
    });

    it("the app role cannot change its plan overrides, billing terms or pause reason", async () => {
      for (const set of [
        `plan_overrides = '{"features":{},"limits":{"maxGuards":99999}}'`,
        "invoice_due_days = 120",
        "grace_days = 120",
        "suspended_for = null",
      ]) {
        await expect(
          asTenant(app, A.tenantId, () =>
            app.query(`update tenants set ${set} where id = $1`, [A.tenantId]),
          ),
        ).rejects.toThrow(/permission denied/);
      }
    });

    it("a support session can only be ended by the app role, never re-pointed", async () => {
      const f = FIXTURES.impersonation_sessions!(A);
      await db.admin.query(f.sql, f.params);
      await asTenant(app, A.tenantId, async () => {
        const ended = await app.query(
          "update impersonation_sessions set ended_at = now(), ended_by = 'support' where id = $1",
          [f.id],
        );
        expect(ended.rowCount).toBe(1);
        await expect(
          app.query("update impersonation_sessions set expires_at = now() + interval '1 day'"),
        ).rejects.toThrow(/permission denied/);
      });
    });

    it("auth_lookups can be read and written by the app role but never updated", async () => {
      await asTenant(app, A.tenantId, async () => {
        await app.query(
          `insert into auth_lookups (kind, key_hash, tenant_id, user_id) values ('email', '\\x01', $1, $2)`,
          [A.tenantId, A.userId],
        );
        await expect(app.query("update auth_lookups set user_id = user_id")).rejects.toThrow(
          /permission denied/,
        );
      });
    });

    it("the platform role can read across tenants (and is the only one that can)", async () => {
      const platform = new pg.Client({ connectionString: db.platformUrl });
      await platform.connect();
      try {
        const r = await platform.query("select count(*)::int as n from tenants");
        expect(r.rows[0].n).toBe(2);
      } finally {
        await platform.end();
      }
    });
  });

  describe("append-only audit log", () => {
    it("rejects UPDATE and DELETE even for the platform role", async () => {
      const platform = new pg.Client({ connectionString: db.platformUrl });
      await platform.connect();
      try {
        await expect(platform.query("update audit_logs set action = 'x'")).rejects.toThrow(
          /append-only/,
        );
        await expect(platform.query("delete from audit_logs")).rejects.toThrow(/append-only/);
      } finally {
        await platform.end();
      }
    });
  });
});
