import { Inject, Injectable } from "@nestjs/common";
import { newId, schema, type Tx } from "@guardops/db";
import {
  CompanyProfile,
  ONBOARDING_STEPS,
  PLAN_FEATURE_WORDS,
  type OnboardingStep,
  TenantSettings,
  WIZARD_STEP_SCHEMAS,
} from "@guardops/shared";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import type { z } from "zod";
import { AuditService, diff } from "../audit/audit.service.js";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { assertPhotoRetention, planOf } from "../billing/plan-gate.js";
import { AppProblem } from "../common/problem.filter.js";
import { Storage, tenantKey } from "../storage/storage.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

type TenantRow = typeof schema.tenants.$inferSelect;

const MAX_LOGO_BYTES = 1024 * 1024;
const LOGO_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

/** Checks the first bytes, so a renamed file can't pretend to be a picture. */
function looksLike(ext: string, b: Buffer): boolean {
  if (ext === "png")
    return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (ext === "jpg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP";
}

export function companyView(t: TenantRow) {
  return {
    id: t.id,
    name: t.name,
    slug: t.slug,
    status: t.status,
    country: t.country,
    timezone: t.timezone,
    currency: t.currency,
    locale: t.locale,
    branding: {
      primaryColor: t.branding?.primaryColor ?? null,
      logoKey: t.branding?.logoKey ?? null,
    },
    settings: TenantSettings.parse(t.settings ?? {}),
    onboarding: {
      step: t.onboardingStep,
      nextStep: ONBOARDING_STEPS[Math.min(t.onboardingStep, ONBOARDING_STEPS.length - 1)],
      completedAt: t.onboardingCompletedAt,
    },
  };
}

/**
 * Company profile, settings and the onboarding wizard (spec §12.5). Settings are ALWAYS re-validated with
 * the shared TenantSettings schema before saving, and every change is audit-logged with what changed.
 */
@Injectable()
export class CompanyService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly audit: AuditService,
    @Inject(Storage) private readonly storage: Storage,
  ) {}

  private async load(tx: Tx, tenantId: string): Promise<TenantRow> {
    const [t] = await tx.select().from(schema.tenants).where(eq(schema.tenants.id, tenantId));
    if (!t) throw new AppProblem("NOT_FOUND");
    return t;
  }

  get(p: TenantPrincipal) {
    return this.tenantDb.run(p.tenantId, async (tx) =>
      companyView(await this.load(tx, p.tenantId)),
    );
  }

  /**
   * Plan limits (D-105) on settings: refuse switching ON something the plan does not include, or
   * raising photo retention above the plan's maximum. Settings already on are left alone (the plan
   * is applied when the feature is used), so an unrelated save never fails.
   */
  private async checkPlan(tx: Tx, before: TenantRow, next: unknown) {
    const was = TenantSettings.parse(before.settings ?? {});
    const now = TenantSettings.parse(next);
    const plan = await planOf(tx);
    if (now.patrols.photoNotes && !was.patrols.photoNotes && !plan.features.patrolPhotoNotes)
      throw new AppProblem("PLAN_LIMIT", PLAN_FEATURE_WORDS.patrolPhotoNotes);
    if (now.patrols.voiceNotes && !was.patrols.voiceNotes && !plan.features.patrolVoiceNotes)
      throw new AppProblem("PLAN_LIMIT", PLAN_FEATURE_WORDS.patrolVoiceNotes);
    const days = now.attendance.selfieRetentionDays;
    if (days > was.attendance.selfieRetentionDays) await assertPhotoRetention(tx, days);
  }

  private async save(
    tx: Tx,
    p: TenantPrincipal,
    ctx: RequestCtx,
    action: string,
    before: TenantRow,
    patch: Partial<typeof schema.tenants.$inferInsert>,
  ) {
    if (patch.settings) await this.checkPlan(tx, before, patch.settings);
    const [after] = await tx
      .update(schema.tenants)
      .set(patch)
      .where(eq(schema.tenants.id, p.tenantId))
      .returning();
    const beforeView = companyView(before);
    const afterView = companyView(after!);
    await this.audit.record(tx, {
      tenantId: p.tenantId,
      actor: { type: "user", id: p.userId },
      action,
      targetType: "company",
      targetId: p.tenantId,
      data: {
        changes: diff(
          {
            ...beforeView,
            ...beforeView.settings,
            settings: undefined,
            onboarding: beforeView.onboarding.step,
          },
          {
            ...afterView,
            ...afterView.settings,
            settings: undefined,
            onboarding: afterView.onboarding.step,
          },
        ),
      },
      ctx,
    });
    return afterView;
  }

  updateProfile(p: TenantPrincipal, input: z.infer<typeof CompanyProfile>, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const before = await this.load(tx, p.tenantId);
      return this.save(tx, p, ctx, "company.profile_updated", before, {
        name: input.name,
        country: input.country,
        timezone: input.timezone,
        currency: input.currency,
        locale: input.locale,
        // The logo is changed only by the upload endpoint, never by a key sent from the browser.
        branding: {
          primaryColor: input.branding.primaryColor,
          logoKey: before.branding?.logoKey ?? null,
        },
      });
    });
  }

  /** Logo upload (PNG, JPEG or WebP, ≤ 1 MB). Stored privately; shown through a short-lived link. */
  async setLogo(p: TenantPrincipal, contentType: string, body: Buffer, ctx: RequestCtx) {
    const ext = LOGO_TYPES[contentType];
    if (!ext) throw new AppProblem("VALIDATION_FAILED", "Use a PNG, JPG or WebP picture");
    if (body.length > MAX_LOGO_BYTES)
      throw new AppProblem("VALIDATION_FAILED", "The picture is too big (most: 1 MB)");
    if (!looksLike(ext, body))
      throw new AppProblem("VALIDATION_FAILED", "This file is not a picture");
    const key = tenantKey(p.tenantId, "branding", `logo-${newId()}.${ext}`);
    await this.storage.put(key, body, contentType);
    const view = await this.tenantDb.run(p.tenantId, async (tx) => {
      const before = await this.load(tx, p.tenantId);
      return this.save(tx, p, ctx, "company.logo_changed", before, {
        branding: { primaryColor: before.branding?.primaryColor ?? null, logoKey: key },
      }).then((v) => ({ v, old: before.branding?.logoKey ?? null }));
    });
    if (view.old?.startsWith(`${tenantKey(p.tenantId)}/`))
      await this.storage.delete(view.old).catch(() => undefined);
    return { logoUrl: await this.storage.signedUrl(key, 3600) };
  }

  async removeLogo(p: TenantPrincipal, ctx: RequestCtx) {
    const old = await this.tenantDb.run(p.tenantId, async (tx) => {
      const before = await this.load(tx, p.tenantId);
      await this.save(tx, p, ctx, "company.logo_removed", before, {
        branding: { primaryColor: before.branding?.primaryColor ?? null, logoKey: null },
      });
      return before.branding?.logoKey ?? null;
    });
    if (old?.startsWith(`${tenantKey(p.tenantId)}/`))
      await this.storage.delete(old).catch(() => undefined);
  }

  async logoUrl(p: TenantPrincipal) {
    const t = await this.tenantDb.run(p.tenantId, (tx) => this.load(tx, p.tenantId));
    const key = t.branding?.logoKey;
    // Only ever sign this company's own files.
    const own = key?.startsWith(`${tenantKey(p.tenantId)}/`) ? key : null;
    return { logoUrl: own ? await this.storage.signedUrl(own, 3600) : null };
  }

  updateSettings(p: TenantPrincipal, input: unknown, ctx: RequestCtx) {
    const settings = TenantSettings.parse(input);
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const before = await this.load(tx, p.tenantId);
      return this.save(tx, p, ctx, "company.settings_updated", before, { settings });
    });
  }

  /**
   * Saves one wizard step. Steps can be revisited; "done" needs the five before it. Each step merges into
   * the current settings and the merged result is validated as a whole.
   */
  saveWizardStep(p: TenantPrincipal, step: OnboardingStep, body: unknown, ctx: RequestCtx) {
    const index = ONBOARDING_STEPS.indexOf(step);
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const before = await this.load(tx, p.tenantId);
      const current = TenantSettings.parse(before.settings ?? {});
      const patch: Partial<typeof schema.tenants.$inferInsert> = {
        onboardingStep: Math.max(before.onboardingStep, index + 1),
      };

      switch (step) {
        case "company": {
          const c = WIZARD_STEP_SCHEMAS.company.parse(body);
          Object.assign(patch, {
            name: c.name,
            country: c.country,
            timezone: c.timezone,
            currency: c.currency,
            locale: c.locale,
            branding: {
              primaryColor: c.branding.primaryColor,
              logoKey: before.branding?.logoKey ?? null,
            },
          });
          break;
        }
        case "workType":
          patch.settings = TenantSettings.parse({
            ...current,
            ...WIZARD_STEP_SCHEMAS.workType.parse(body),
          });
          break;
        case "strictness":
          patch.settings = TenantSettings.parse({
            ...current,
            ...WIZARD_STEP_SCHEMAS.strictness.parse(body),
          });
          break;
        case "rules": {
          const r = WIZARD_STEP_SCHEMAS.rules.parse(body);
          patch.settings = TenantSettings.parse({
            ...current,
            shiftRules: r.shiftRules,
            patrols: { ...current.patrols, ...r.patrols },
          });
          break;
        }
        case "pay":
          patch.settings = TenantSettings.parse({
            ...current,
            pay: WIZARD_STEP_SCHEMAS.pay.parse(body).pay,
          });
          break;
        case "done":
          if (before.onboardingStep < ONBOARDING_STEPS.indexOf("done")) {
            throw new AppProblem("VALIDATION_FAILED", "Please finish the earlier steps first");
          }
          patch.onboardingCompletedAt = before.onboardingCompletedAt ?? new Date();
          break;
      }
      return this.save(
        tx,
        p,
        ctx,
        step === "done" ? "company.onboarding_completed" : `company.onboarding.${step}`,
        before,
        patch,
      );
    });
  }

  /**
   * The Home set-up checklist (spec §5.3), from the company's real data: sites, guards, a schedule for
   * the next two weeks, a supervisor (or an invitation), and at least one guard phone activated.
   */
  setup(p: TenantPrincipal): Promise<CompanySetup> {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const now = new Date();
      const one = async (q: Promise<{ n: number }[]>) => ((await q)[0]?.n ?? 0) > 0;
      const n = sql<number>`count(*)::int`;
      const [sites, staff, schedule, supervisors, invited, app] = await Promise.all([
        one(tx.select({ n }).from(schema.sites).where(isNull(schema.sites.deletedAt))),
        one(
          tx
            .select({ n })
            .from(schema.users)
            .where(and(eq(schema.users.role, "GUARD"), isNull(schema.users.deletedAt))),
        ),
        one(
          tx
            .select({ n })
            .from(schema.shifts)
            .where(
              and(
                gt(schema.shifts.endAt, now),
                lt(schema.shifts.startAt, new Date(now.getTime() + 14 * 86_400_000)),
              ),
            ),
        ),
        one(
          tx
            .select({ n })
            .from(schema.users)
            .where(and(eq(schema.users.role, "SUPERVISOR"), isNull(schema.users.deletedAt))),
        ),
        one(
          tx
            .select({ n })
            .from(schema.invitations)
            .where(eq(schema.invitations.role, "SUPERVISOR")),
        ),
        one(
          tx
            .select({ n })
            .from(schema.devices)
            .where(sql`${schema.devices.publicKey} IS NOT NULL`),
        ),
      ]);
      return { sites, staff, schedule, supervisors: supervisors || invited, app };
    });
  }
}

export interface CompanySetup {
  sites: boolean;
  staff: boolean;
  schedule: boolean;
  supervisors: boolean;
  app: boolean;
}
