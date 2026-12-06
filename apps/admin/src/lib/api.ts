"use client";

import { COOKIE_CSRF, HEADER_CSRF, type ProblemDetails } from "@guardops/shared";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000").replace(
  /\/$/,
  "",
);

/** An API error with the server's plain-words problem (RFC 9457). Never shows codes to people. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly problem: ProblemDetails | null,
  ) {
    super(problem?.title ?? `Request failed (${status})`);
  }
  get code() {
    return this.problem?.code;
  }
  /** Field → plain-words message, for showing next to form inputs. */
  get fieldErrors(): Record<string, string> {
    return Object.fromEntries((this.problem?.errors ?? []).map((e) => [e.path, e.message]));
  }
}

function readCookie(name: string): string | undefined {
  if (typeof document === "undefined") return undefined;
  return document.cookie
    .split("; ")
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

type Realm = "tenant" | "platform";
const refreshing: Partial<Record<Realm, Promise<boolean>>> = {};

/** One refresh at a time per realm, shared by every request that got a 401. */
function refresh(realm: Realm): Promise<boolean> {
  refreshing[realm] ??= fetch(
    `${API_URL}/v1/${realm === "platform" ? "platform/" : ""}auth/refresh`,
    {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: "{}",
    },
  )
    .then((r) => r.ok)
    .catch(() => false)
    .finally(() => {
      delete refreshing[realm];
    });
  return refreshing[realm]!;
}

/** Renews the sign-in cookie (e.g. before reconnecting the live map). False = signed out. */
export function refreshSession(): Promise<boolean> {
  return refresh("tenant");
}

export async function api<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown; realm?: Realm; retry?: boolean } = {},
): Promise<T> {
  const method = init.method ?? "GET";
  const realm = init.realm ?? (path.startsWith("/v1/platform") ? "platform" : "tenant");
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const csrf = readCookie(COOKIE_CSRF);
  if (csrf && method !== "GET") headers[HEADER_CSRF] = csrf;

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method,
      credentials: "include",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(0, null);
  }

  const isAuthCall = /\/auth\/(login|refresh|mfa)/.test(path);
  if (res.status === 401 && init.retry !== false && !isAuthCall && (await refresh(realm))) {
    return api<T>(path, { ...init, retry: false });
  }
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as ProblemDetails | null;
    throw new ApiError(res.status, problem);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Plain-words message for any error (network included). */
export function errorText(err: unknown, fallback: string, offline: string): string {
  if (err instanceof ApiError) return err.status === 0 ? offline : (err.problem?.title ?? fallback);
  return fallback;
}

/** Sends a file as the raw request body (spreadsheets, pictures). The name goes in `x-file-name`. */
export async function apiUpload<T = unknown>(
  path: string,
  file: File | Blob,
  method: "POST" | "PUT" = "POST",
  retry = true,
): Promise<T> {
  const headers: Record<string, string> = {
    "content-type": file.type || "application/octet-stream",
  };
  if (file instanceof File) headers["x-file-name"] = encodeURIComponent(file.name);
  const csrf = readCookie(COOKIE_CSRF);
  if (csrf) headers[HEADER_CSRF] = csrf;
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { method, credentials: "include", headers, body: file });
  } catch {
    throw new ApiError(0, null);
  }
  if (res.status === 401 && retry && (await refresh("tenant")))
    return apiUpload<T>(path, file, method, false);
  if (!res.ok)
    throw new ApiError(res.status, (await res.json().catch(() => null)) as ProblemDetails | null);
  return (await res.json()) as T;
}

/** A link to a file the API makes (e.g. the import template), fetched with the session cookie. */
export async function downloadFile(path: string, fileName: string): Promise<void> {
  const res = await fetch(`${API_URL}${path}`, { credentials: "include" });
  if (!res.ok) throw new ApiError(res.status, null);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}
