"use client";

import type {
  CompanyBillingState,
  ImpersonationInfo,
  Permission,
  SessionUser,
  TenantSettings,
} from "@guardops/shared";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { api, ApiError } from "./api";

export interface Company {
  id: string;
  name: string;
  status: "trial" | "active" | "past_due" | "suspended" | "archived";
  /** Phase 9: a pause by the platform ("manual") or for an unpaid invoice ("nonpayment"). */
  suspendedFor?: "manual" | "nonpayment" | null;
  /** Phase 9: plan, trial end and what is owed (for the banners). */
  billing?: CompanyBillingState;
  country: string;
  timezone: string;
  currency: string;
  locale: string;
  branding: { primaryColor: string | null; logoKey: string | null };
  onboardingStep: number;
  onboardingCompleted: boolean;
  settings: TenantSettings;
}

export interface Session {
  user: SessionUser;
  company: Company;
  permissions: Permission[];
  /** Set while GuardOps support views the company (read-only, D-103). */
  impersonation?: ImpersonationInfo | null;
}

interface SessionState {
  session: Session | null;
  loading: boolean;
  reload: () => Promise<void>;
  can: (p: Permission) => boolean;
  signOut: () => Promise<void>;
}

const Ctx = createContext<SessionState | null>(null);

export function useSession(): SessionState {
  const s = useContext(Ctx);
  if (!s) throw new Error("useSession outside SessionProvider");
  return s;
}

/**
 * Loads `/v1/auth/me` for the agency area. Not signed in → /login. A new company that hasn't finished
 * the wizard → /onboarding (for people who may change company settings).
 */
export function SessionProvider({
  children,
  requireOnboarded = true,
}: {
  children: React.ReactNode;
  requireOnboarded?: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    try {
      setSession(await api<Session>("/v1/auth/me"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace(`/login?next=${encodeURIComponent(pathname)}`);
        return;
      }
      throw err;
    } finally {
      setLoading(false);
    }
  }, [router, pathname]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!session || !requireOnboarded) return;
    if (!session.company.onboardingCompleted && session.permissions.includes("company.write")) {
      router.replace("/onboarding");
    }
  }, [session, requireOnboarded, router]);

  const signOut = useCallback(async () => {
    await api("/v1/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
    router.replace("/login");
  }, [router]);

  const can = useCallback((p: Permission) => !!session?.permissions.includes(p), [session]);

  return <Ctx.Provider value={{ session, loading, reload, can, signOut }}>{children}</Ctx.Provider>;
}
