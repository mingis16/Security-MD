import { Injectable } from "@nestjs/common";
import { schema, type Tx } from "@guardops/db";
import {
  CompanyProfile,
  ONBOARDING_STEPS,
  type OnboardingStep,
  TenantSettings,
  WIZARD_STEP_SCHEMAS,
} from "@guardops/shared";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { AuditService, diff } from "../audit/audit.service.js";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

type TenantRow = typeof schema.tenants.$inferSelect;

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

  private async save(
    tx: Tx,
    p: TenantPrincipal,
    ctx: RequestCtx,
    action: string,
    before: TenantRow,
    patch: Partial<typeof schema.tenants.$inferInsert>,
  ) {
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
        branding: input.branding,
      });
    });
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
            branding: c.branding,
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
}
