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
