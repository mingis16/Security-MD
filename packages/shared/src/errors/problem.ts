/**
 * RFC 9457 "Problem Details for HTTP APIs" — the single error format for every API response (§16).
 * `code` is a stable machine key; clients map it to a plain-words, translated message (§5.1:
 * "Never show error codes"). `detail` is safe for logs/admins but is never a stack trace.
 */
import { z } from "zod";

export const ERROR_CODES = [
  "VALIDATION_FAILED",
  "UNAUTHENTICATED",
  "INVALID_CREDENTIALS",
  "ACCOUNT_LOCKED",
  "MFA_CODE_WRONG",
  "CODE_INVALID",
  "LINK_EXPIRED",
  "CSRF_FAILED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_LIMITED",
  "TENANT_SUSPENDED",
  "PLAN_LIMIT",
  "SUPPORT_READ_ONLY",
  "APP_UPDATE_REQUIRED",
  "SERVICE_UNAVAILABLE",
  "INTERNAL",
] as const;
export const ErrorCode = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

export const FieldError = z.object({
  path: z.string(),
  /** i18n key for a plain-words message, e.g. "errors.field.required". */
  messageKey: z.string(),
  message: z.string(),
});
export type FieldError = z.infer<typeof FieldError>;

export const ProblemDetails = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int().min(400).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
  code: ErrorCode,
  requestId: z.string().optional(),
  errors: z.array(FieldError).optional(),
});
export type ProblemDetails = z.infer<typeof ProblemDetails>;

const TITLES: Record<ErrorCode, { status: number; title: string }> = {
  VALIDATION_FAILED: { status: 400, title: "Some information is missing or wrong" },
  UNAUTHENTICATED: { status: 401, title: "Please sign in again" },
  INVALID_CREDENTIALS: { status: 401, title: "The email or password is wrong" },
  ACCOUNT_LOCKED: {
    status: 423,
    title: "Too many wrong tries. Please wait 15 minutes and try again",
  },
  MFA_CODE_WRONG: { status: 401, title: "That code is wrong. Type the newest code from your app" },
  CODE_INVALID: {
    status: 400,
    title: "This code is wrong or too old. Ask your manager for a new one",
  },
  LINK_EXPIRED: {
    status: 410,
    title: "This link is too old or was already used. Ask for a new one",
  },
  CSRF_FAILED: { status: 403, title: "Please reload the page and try again" },
  FORBIDDEN: { status: 403, title: "You are not allowed to do this" },
  NOT_FOUND: { status: 404, title: "We could not find this" },
  CONFLICT: { status: 409, title: "This was changed by someone else" },
  RATE_LIMITED: { status: 429, title: "Too many tries. Please wait a moment" },
  TENANT_SUSPENDED: { status: 403, title: "Your company account is paused" },
  PLAN_LIMIT: { status: 403, title: "This is not included in your plan" },
  SUPPORT_READ_ONLY: { status: 403, title: "Support view is read-only" },
  APP_UPDATE_REQUIRED: { status: 426, title: "Please update the app" },
  SERVICE_UNAVAILABLE: { status: 503, title: "The service is busy. Please try again soon" },
  INTERNAL: { status: 500, title: "Something went wrong on our side" },
};

export function problemStatus(code: ErrorCode): number {
  return TITLES[code].status;
}

export function makeProblem(
  code: ErrorCode,
  extra: Partial<Omit<ProblemDetails, "code" | "status" | "title" | "type">> & {
    status?: number;
  } = {},
): ProblemDetails {
  const base = TITLES[code];
  return {
    type: `https://errors.guardops.app/${code.toLowerCase().replace(/_/g, "-")}`,
    title: base.title,
    status: extra.status ?? base.status,
    code,
    ...(extra.detail !== undefined && { detail: extra.detail }),
    ...(extra.instance !== undefined && { instance: extra.instance }),
    ...(extra.requestId !== undefined && { requestId: extra.requestId }),
    ...(extra.errors !== undefined && { errors: extra.errors }),
  };
}

const ZOD_DEFAULT_MESSAGE = /^(Invalid|Too (small|big)|Expected|Unrecognized|Required)\b/;

/** Converts a zod error into plain-words field errors. */
export function zodToFieldErrors(error: z.ZodError): FieldError[] {
  return error.issues.map((issue) => {
    const path = issue.path.join(".");
    // Our schemas pass plain-words messages ("Check the phone number"); keep those. zod's own default
    // messages are technical ("Invalid string: …", "Too small: …") and get replaced below.
    if (issue.code !== "custom" && !ZOD_DEFAULT_MESSAGE.test(issue.message)) {
      return { path, messageKey: "errors.field.custom", message: issue.message };
    }
    switch (issue.code) {
      case "invalid_type":
        return issue.input === undefined
          ? { path, messageKey: "errors.field.required", message: "Please fill this in" }
          : { path, messageKey: "errors.field.invalid", message: "This does not look right" };
      case "too_small":
        return {
          path,
          messageKey: "errors.field.tooShort",
          message: "This is too short or too small",
        };
      case "too_big":
        return { path, messageKey: "errors.field.tooLong", message: "This is too long or too big" };
      case "custom":
        // Our own refinements already speak plain words ("The boundary lines cross. Draw it again").
        return { path, messageKey: "errors.field.custom", message: issue.message };
      default:
        return { path, messageKey: "errors.field.invalid", message: "This does not look right" };
    }
  });
}
