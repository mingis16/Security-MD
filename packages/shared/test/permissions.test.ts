import { describe, expect, it } from "vitest";
import {
  ADMIN_WEB_ROLES,
  can,
  canAssignRole,
  InviteRequest,
  mfaRequired,
  ROLE_PERMISSIONS,
  ROLES,
  TENANT_ROLES,
} from "../src";

describe("permission matrix (§6)", () => {
  it("defines every role", () => {
    for (const role of ROLES) expect(ROLE_PERMISSIONS[role]).toBeDefined();
  });

  it("only OWNER, ADMIN and PAYROLL can see salary and pay", () => {
    const canSeePay = TENANT_ROLES.filter((r) => can(r, "pay.read"));
    expect(canSeePay.sort()).toEqual(["ADMIN", "OWNER", "PAYROLL"]);
  });

  it("supervisors and client viewers never see pay", () => {
    for (const p of ["pay.read", "pay.write", "pay.export"] as const) {
      expect(can("SUPERVISOR", p)).toBe(false);
      expect(can("CLIENT_VIEWER", p)).toBe(false);
      expect(can("OPS_MANAGER", p)).toBe(false);
    }
  });

  it("guards only have self-service permissions", () => {
    expect(ROLE_PERMISSIONS.GUARD.every((p) => p.startsWith("self."))).toBe(true);
  });

  it("client viewers are read-only and portal-only", () => {
    expect(ROLE_PERMISSIONS.CLIENT_VIEWER).toEqual(["portal.view"]);
  });

  it("platform roles have no tenant permissions, and tenant roles no platform ones", () => {
    expect(ROLE_PERMISSIONS.SUPER_ADMIN.every((p) => p.startsWith("platform."))).toBe(true);
    expect(ROLE_PERMISSIONS.PLATFORM_SUPPORT.every((p) => p.startsWith("platform."))).toBe(true);
    for (const r of TENANT_ROLES)
      expect(ROLE_PERMISSIONS[r].some((p) => p.startsWith("platform."))).toBe(false);
  });

  it("platform support cannot change tenants", () => {
    expect(can("PLATFORM_SUPPORT", "platform.tenants.write")).toBe(false);
    expect(can("SUPER_ADMIN", "platform.tenants.write")).toBe(true);
  });

  it("requires MFA for owner, admin, payroll and platform roles (§16)", () => {
    expect(ROLES.filter(mfaRequired).sort()).toEqual(
      ["ADMIN", "OWNER", "PAYROLL", "PLATFORM_SUPPORT", "SUPER_ADMIN"].sort(),
    );
  });

  it("guards and client viewers don't use the admin web app", () => {
    expect(ADMIN_WEB_ROLES).not.toContain("GUARD");
    expect(ADMIN_WEB_ROLES).not.toContain("CLIENT_VIEWER");
  });
});

describe("who can give which role", () => {
  it("only an OWNER can make another OWNER", () => {
    expect(canAssignRole("OWNER", "OWNER")).toBe(true);
    expect(canAssignRole("ADMIN", "OWNER")).toBe(false);
  });

  it("admins can invite the other web roles", () => {
    for (const r of ["ADMIN", "OPS_MANAGER", "SUPERVISOR", "PAYROLL", "CLIENT_VIEWER"] as const) {
      expect(canAssignRole("ADMIN", r)).toBe(true);
    }
  });

  it("nobody invites guards or platform staff through the web invite", () => {
    expect(canAssignRole("OWNER", "GUARD")).toBe(false);
    expect(canAssignRole("OWNER", "SUPER_ADMIN")).toBe(false);
  });

  it("roles without users.invite can't give any role", () => {
    for (const actor of [
      "OPS_MANAGER",
      "SUPERVISOR",
      "PAYROLL",
      "GUARD",
      "CLIENT_VIEWER",
    ] as const) {
      expect(canAssignRole(actor, "SUPERVISOR")).toBe(false);
    }
  });

  it("the invite form rejects GUARD and platform roles", () => {
    const base = { email: "a@b.co", fullName: "Aminata Sesay" };
    expect(InviteRequest.safeParse({ ...base, role: "SUPERVISOR" }).success).toBe(true);
    expect(InviteRequest.safeParse({ ...base, role: "GUARD" }).success).toBe(false);
    expect(InviteRequest.safeParse({ ...base, role: "SUPER_ADMIN" }).success).toBe(false);
  });
});
