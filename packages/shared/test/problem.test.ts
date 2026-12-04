import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ERROR_CODES, enMessages, makeProblem, ProblemDetails, t, zodToFieldErrors } from "../src";

describe("problem details (RFC 9457)", () => {
  it.each(ERROR_CODES)("makeProblem(%s) is a valid problem document", (code) => {
    const p = makeProblem(code, { requestId: "req-1" });
    expect(ProblemDetails.parse(p)).toEqual(p);
    expect(p.type).toMatch(/^https:\/\//);
    // Plain words, never a raw code, in the title.
    expect(p.title).not.toContain("_");
  });

  it("turns zod issues into plain-words field errors", () => {
    const schema = z.object({ name: z.string().min(2), phone: z.string() });
    const r = schema.safeParse({ name: "A" });
    expect(r.success).toBe(false);
    if (r.success) return;
    const errs = zodToFieldErrors(r.error);
    expect(errs).toContainEqual({
      path: "name",
      messageKey: "errors.field.tooShort",
      message: expect.any(String),
    });
    expect(errs).toContainEqual({
      path: "phone",
      messageKey: "errors.field.required",
      message: "Please fill this in",
    });
    for (const e of errs) expect(t(enMessages, e.messageKey as never)).not.toBe(e.messageKey);
  });
});

describe("i18n", () => {
  it("glossary keys all resolve to plain words", () => {
    expect(t(enMessages, "glossary.geofence")).toBe("Site boundary");
    expect(t(enMessages, "glossary.tenant")).toBe("Company");
  });
});
