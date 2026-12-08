/**
 * Background job names and payloads shared by the API (which adds jobs) and the worker (which runs
 * them). Every tenant job carries `tenantId` (spec §7 namespacing). Redis key prefix: "guardops".
 */
import { z } from "zod";

export const JOB_QUEUE_PREFIX = "guardops";

export const JOB_QUEUES = {
  system: "system",
  imports: "imports",
  roster: "roster",
  selfies: "selfies",
  patrols: "patrols",
  tracking: "tracking",
  alerts: "alerts",
  notify: "notify",
  /** Phase 8: running totals from the pay outbox, and the morning client reports. */
  pay: "pay",
  /** Phase 9: the usage meter, monthly draft invoices, late-payment steps and their emails. */
  billing: "billing",
} as const;

export const StaffImportJob = z.object({ tenantId: z.uuid(), importJobId: z.uuid() });
export type StaffImportJob = z.infer<typeof StaffImportJob>;

/** Stamp a clock-in selfie (watermark + strip EXIF) after the event is stored (spec §9.4). */
export const SelfieStampJob = z.object({ tenantId: z.uuid(), eventId: z.uuid() });
export type SelfieStampJob = z.infer<typeof SelfieStampJob>;

/**
 * Clean a newly sent registered face photo (strip EXIF, re-encode) into its final key (Phase 4).
 * Same `selfies` queue, job name "reference-photo".
 */
export const ReferencePhotoJob = z.object({
  tenantId: z.uuid(),
  guardId: z.uuid(),
  photoId: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ReferencePhotoJob = z.infer<typeof ReferencePhotoJob>;

/** Clean a patrol photo into patrol evidence (Phase 5). `selfies` queue, job name "patrol-photo". */
export const PatrolPhotoJob = ReferencePhotoJob;
export type PatrolPhotoJob = ReferencePhotoJob;

/**
 * Start (or move) watching a shift for missed patrols (Phase 5, spec §10.5): the worker puts it in its
 * due index at `at`. `patrols` queue, job name "watch".
 */
export const PatrolWatchJob = z.object({
  tenantId: z.uuid(),
  assignmentId: z.uuid(),
  at: z.iso.datetime({ offset: true }),
});
export type PatrolWatchJob = z.infer<typeof PatrolWatchJob>;
