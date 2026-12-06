/**
 * Request/response shapes for sign-in (spec §4 Auth, §12.1, §16). Shared by the API (validation) and the
 * admin and guard apps (forms), so both sides agree on the rules.
 */
import { z } from "zod";
import { type Role } from "./enums";
import { INVITABLE_ROLES } from "./permissions";

export const Email = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email({ error: "This does not look like an email address" }));

/** 10+ characters. Length beats complexity rules; we also reject the very common ones. */
export const Password = z
  .string()
  .min(10, "Use at least 10 characters")
  .max(200)
  .refine((p) => !COMMON_PASSWORDS.has(p.toLowerCase()), "This password is too easy to guess");

const COMMON_PASSWORDS = new Set([
  "password12",
  "password123",
  "1234567890",
  "0123456789",
  "qwertyuiop",
  "iloveyou12",
  "abcdefghij",
  "password1234",
  "12345678910",
]);

/** Guard PIN: 4–6 digits (§12.1), entered on a big number keypad. */
export const Pin = z.string().regex(/^\d{4,6}$/, "Use 4 to 6 numbers");
export const TotpCode = z.string().regex(/^\d{6}$/, "Type the 6 numbers from your app");
/** Guard activation code: 8 digits so it can be typed on the number keypad and read out by phone. */
export const ActivationCode = z
  .string()
  .transform((s) => s.replace(/\D/g, ""))
  .pipe(z.string().length(8, "The code has 8 numbers"));

export const LoginRequest = z.object({ email: Email, password: z.string().min(1).max(200) });
export type LoginRequest = z.infer<typeof LoginRequest>;

export const MfaVerifyRequest = z.object({ mfaToken: z.string().min(10), code: TotpCode });
export const MfaEnrollConfirmRequest = MfaVerifyRequest;

export const InviteRequest = z.object({
  email: Email,
  fullName: z.string().trim().min(2).max(120),
  role: z.enum(INVITABLE_ROLES),
  /** Client contacts (CLIENT_VIEWER): the client whose sites they see in the portal (Phase 8). */
  clientId: z.uuid().nullish(),
});
export type InviteRequest = z.infer<typeof InviteRequest>;

export const AcceptInviteRequest = z.object({
  token: z.string().min(20),
  fullName: z.string().trim().min(2).max(120),
  password: Password,
});

export const GuardActivateRequest = z.object({
  code: ActivationCode,
  pin: Pin,
  device: z.object({
    platform: z.enum(["android", "ios"]),
    model: z.string().max(100).optional(),
    osVersion: z.string().max(40).optional(),
    appVersion: z.string().max(40).optional(),
    /**
     * The phone's hardware-backed public key (EC P-256, base64 SPKI DER), spec §9.3. Every event is
     * signed with the matching private key, which never leaves the phone. Optional only so older test
     * clients can still sign in; events from a device without a key are rejected.
     */
    publicKey: z
      .string()
      .min(80)
      .max(400)
      .regex(/^[A-Za-z0-9+/=]+$/)
      .optional(),
  }),
  /** The guard agreed to clock-in photos (spec §9.4); the version of the words they saw. */
  photoConsentVersion: z.number().int().min(1).max(100).optional(),
});

export const GuardPinLoginRequest = z.object({
  tenantId: z.uuid(),
  deviceId: z.uuid(),
  pin: Pin,
});

export const RefreshRequest = z.object({ refreshToken: z.string().min(20).optional() });

/** What a successful password check returns. The web app follows `next`. */
export const LOGIN_NEXT_STEPS = ["done", "mfa_verify", "mfa_setup"] as const;
export type LoginNextStep = (typeof LOGIN_NEXT_STEPS)[number];

export interface LoginResponse {
  next: LoginNextStep;
  /** Short-lived token proving the password step passed; only for `mfa_verify` / `mfa_setup`. */
  mfaToken?: string;
  user?: SessionUser;
}

export interface SessionUser {
  id: string;
  kind: "tenant" | "platform";
  tenantId: string | null;
  role: Role;
  fullName: string;
  email: string | null;
  mfaEnabled: boolean;
  preferredLanguage: string;
}

/** Session cookie names (web). Access + refresh are httpOnly; the CSRF cookie is readable by JS. */
export const COOKIE_ACCESS = "go_at";
export const COOKIE_REFRESH = "go_rt";
export const COOKIE_CSRF = "go_csrf";
export const HEADER_CSRF = "x-csrf-token";
