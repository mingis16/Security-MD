/** Lockout policy shared by passwords, PINs and MFA codes (spec §16: "PIN/password lockouts"). */
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;

export function isLocked(row: { lockedUntil: Date | null }, now = new Date()): boolean {
  return !!row.lockedUntil && row.lockedUntil > now;
}

/** The counter update after a wrong password/PIN/code. The 5th wrong try locks for 15 minutes. */
export function afterFailure(row: { failedLogins: number }, now = new Date()) {
  const failedLogins = row.failedLogins + 1;
  return failedLogins >= MAX_FAILED_ATTEMPTS
    ? { failedLogins: 0, lockedUntil: new Date(now.getTime() + LOCK_MINUTES * 60_000) }
    : { failedLogins, lockedUntil: null };
}

export const AFTER_SUCCESS = { failedLogins: 0, lockedUntil: null } as const;
