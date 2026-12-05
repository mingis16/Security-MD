import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/config/env.js";
import {
  GoogleIntegrityVerifier,
  type IntegrityPayload,
  judgeIntegrity,
  NoIntegrityVerifier,
} from "../src/attendance/integrity.js";

const now = new Date("2026-12-05T10:00:00Z");
const want = { nonce: "n".repeat(43), packageName: "app.guardops.guard", certs: [], now };
const good: IntegrityPayload = {
  requestDetails: {
    requestPackageName: "app.guardops.guard",
    nonce: "n".repeat(43),
    timestampMillis: String(now.getTime() - 5_000),
  },
  appIntegrity: {
    appRecognitionVerdict: "UNRECOGNIZED_VERSION",
    packageName: "app.guardops.guard",
    certificateSha256Digest: ["abc123"],
    versionCode: "3",
  },
  deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] },
  accountDetails: { appLicensingVerdict: "UNLICENSED" },
};

describe("judging a Play Integrity verdict", () => {
  it("passes a real phone running our app installed from a link (no Play licence needed)", () => {
    expect(judgeIntegrity(good, want)).toMatchObject({
      status: "passed",
      detail: { problems: [], licensing: "UNLICENSED" },
    });
  });

  it("fails a rooted phone or emulator (no integrity label)", () => {
    const v = { ...good, deviceIntegrity: { deviceRecognitionVerdict: [] } };
    expect(judgeIntegrity(v, want).detail.problems).toEqual(["DEVICE_NOT_TRUSTED"]);
    const missing = { ...good, deviceIntegrity: {} };
    expect(judgeIntegrity(missing, want).status).toBe("failed");
  });

  it("fails a verdict for another nonce, another app, or an old one (replay)", () => {
    const rd = good.requestDetails!;
    expect(
      judgeIntegrity({ ...good, requestDetails: { ...rd, nonce: "other" } }, want).detail.problems,
    ).toContain("NONCE_MISMATCH");
    expect(
      judgeIntegrity({ ...good, requestDetails: { ...rd, requestPackageName: "evil.app" } }, want)
        .detail.problems,
    ).toContain("PACKAGE_MISMATCH");
    expect(
      judgeIntegrity(
        { ...good, requestDetails: { ...rd, timestampMillis: String(now.getTime() - 3_600_000) } },
        want,
      ).detail.problems,
    ).toContain("STALE_VERDICT");
  });

  it("fails a re-signed copy of the app when our signing certificate is configured", () => {
    expect(judgeIntegrity(good, { ...want, certs: ["abc123"] }).status).toBe("passed");
    expect(judgeIntegrity(good, { ...want, certs: ["ourcert"] }).detail.problems).toEqual([
      "APP_RESIGNED",
    ]);
  });
});

describe("integrity verifiers", () => {
  it("the STUB never decodes anything", async () => {
    const v = new NoIntegrityVerifier();
    expect(v.stub).toBe(true);
    expect(await v.decode()).toBeNull();
  });

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const account = {
    client_email: "integrity@project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const env = {
    GUARD_APP_PACKAGE: "app.guardops.guard",
    GOOGLE_SERVICE_ACCOUNT_JSON_B64: Buffer.from(JSON.stringify(account)).toString("base64"),
  } as Env;

  it("Google: gets an OAuth token with the service account, then decodes the token", async () => {
    const calls: { url: string; body: string; auth?: string }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({
        url,
        body: String(init.body),
        auth: (init.headers as Record<string, string>).authorization,
      });
      if (url.includes("oauth2"))
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }));
      return new Response(JSON.stringify({ tokenPayloadExternal: good }));
    }) as typeof fetch;
    const v = new GoogleIntegrityVerifier(env, fakeFetch);
    expect(v.stub).toBe(false);
    expect(await v.decode("integrity-token")).toEqual(good);
    expect(calls[0]!.url).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0]!.body).toContain(
      "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer",
    );
    expect(calls[1]!.url).toBe(
      "https://playintegrity.googleapis.com/v1/app.guardops.guard:decodeIntegrityToken",
    );
    expect(JSON.parse(calls[1]!.body)).toEqual({ integrity_token: "integrity-token" });
    expect(calls[1]!.auth).toBe("Bearer tok");
    // The OAuth token is reused.
    await v.decode("again");
    expect(calls.filter((c) => c.url.includes("oauth2"))).toHaveLength(1);
  });

  it("Google: any refusal or outage means 'could not check', never 'failed'", async () => {
    const refuse = (async (url: string) =>
      url.includes("oauth2")
        ? new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }))
        : new Response("bad token", { status: 400 })) as typeof fetch;
    expect(await new GoogleIntegrityVerifier(env, refuse).decode("x")).toBeNull();
    const down = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    expect(await new GoogleIntegrityVerifier(env, down).decode("x")).toBeNull();
  });
});
