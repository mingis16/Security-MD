import { z } from "zod";

/** A plain-words error for one form field, returned like any other validation error. */
export function fieldError(path: (string | number)[], message: string): z.ZodError {
  return new z.ZodError([{ code: "custom", path, message, input: undefined }]);
}

export const Id = z.uuid();

/** Postgres error details (drizzle wraps the driver error in `cause`). */
export function pgError(err: unknown): { code?: string; constraint?: string } {
  const e = (err as { cause?: unknown })?.cause ?? err;
  return (e ?? {}) as { code?: string; constraint?: string };
}

export const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Soft-deleted rows can be restored for 30 days (spec §8). */
export const RESTORE_WINDOW_MS = 30 * 86_400_000;
