/**
 * Plan switches and limits (spec §12.4 "plans with feature flags and limits", D-105). Plain helpers
 * that run inside a company transaction (RLS shows only that company's row). A refusal is a
 * PLAN_LIMIT problem with plain words the apps show as-is.
 */
import { currentTenantPlan, guardLimitText, guardRoom, type Tx } from "@guardops/db";
import { type EffectivePlan, PLAN_FEATURE_WORDS, type PlanFeature } from "@guardops/shared";
import { AppProblem } from "../common/problem.filter.js";

export async function planOf(tx: Tx): Promise<EffectivePlan> {
  const plan = await currentTenantPlan(tx);
  if (!plan) throw new AppProblem("NOT_FOUND");
  return plan;
}

export async function requireFeature(tx: Tx, feature: PlanFeature): Promise<void> {
  const plan = await planOf(tx);
  if (!plan.features[feature]) throw new AppProblem("PLAN_LIMIT", PLAN_FEATURE_WORDS[feature]);
}

/** Before adding `adding` new guard accounts (or switching guards back on). */
export async function assertGuardRoom(tx: Tx, adding = 1): Promise<void> {
  const room = await guardRoom(tx);
  if (room.limit !== null && room.left < adding)
    throw new AppProblem("PLAN_LIMIT", guardLimitText(room.limit));
}

/** Settings → Clock-ins: photos may be kept at most as long as the plan allows. */
export async function assertPhotoRetention(tx: Tx, days: number): Promise<void> {
  const plan = await planOf(tx);
  if (days > plan.limits.photoRetentionDaysMax)
    throw new AppProblem(
      "PLAN_LIMIT",
      `Your plan keeps clock-in photos for at most ${plan.limits.photoRetentionDaysMax} days`,
    );
}
