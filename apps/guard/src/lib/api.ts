import { HEADER_APP_VERSION } from "@guardops/shared";
import { API_URL, APP_VERSION } from "./config";
import { refreshToken } from "./secure";
import { appStore } from "./store";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** True for "no connection / server unreachable" — the caller keeps the event queued. */
export const isOffline = (e: unknown) =>
  e instanceof TypeError || (e instanceof ApiError && e.status >= 500);

async function raw(method: string, path: string, body?: unknown, token?: string | null) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      accept: "application/json",
      [HEADER_APP_VERSION]: APP_VERSION,
      ...(body !== undefined && { "content-type": "application/json" }),
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 426) appStore.set({ updateRequired: true });
  const text = await res.text();
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) {
    throw new ApiError(
      res.status,
      String(json.code ?? "ERROR"),
      String(json.title ?? res.statusText),
    );
  }
  return json;
}

let refreshing: Promise<string | null> | null = null;

/** Swaps the refresh token for a new pair (rotation); null means "sign in with the PIN again". */
async function refresh(): Promise<string | null> {
  refreshing ??= (async () => {
    const rt = await refreshToken.get();
    if (!rt) return null;
    try {
      const r = await raw("POST", "/v1/auth/refresh", { refreshToken: rt });
      await refreshToken.set(String(r.refreshToken));
      appStore.set({ accessToken: String(r.accessToken) });
      return String(r.accessToken);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        await refreshToken.clear();
        appStore.set({ accessToken: null, unlocked: false, signedOut: true });
        return null;
      }
      throw e;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Signed-in call: adds the token and refreshes it once on 401. */
export async function api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  let token = appStore.get().accessToken ?? (await refresh());
  if (!token) throw new ApiError(401, "UNAUTHENTICATED", "Please sign in");
  try {
    return (await raw(method, path, body, token)) as T;
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 401) throw e;
    token = await refresh();
    if (!token) throw e;
    return (await raw(method, path, body, token)) as T;
  }
}

/** Calls that don't need a token (activation, PIN sign-in, app config). */
export function publicApi<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  return raw(method, path, body) as Promise<T>;
}
