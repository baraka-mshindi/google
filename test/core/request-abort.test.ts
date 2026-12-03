// The deadline tests use fakes. These go through the real google-auth-library
// and @googleapis modules (HTTP intercepted by nock) to prove the abort signal
// reaches the request, so a timed-out call does not keep a socket waiting.
import { generateKeyPairSync } from "node:crypto";
import nock from "nock";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createCalendarApiTransport } from "../../src/calendar/transport.js";
import { withDeadline } from "../../src/core/deadline.js";
import { GoogleTimeoutError } from "../../src/core/errors.js";
import { createGoogleAuthGateway } from "../../src/core/oauth/google-gateway.js";
import { createServiceAccountTokenSource } from "../../src/core/service-account.js";
import { createGmailApiTransport } from "../../src/gmail/transport.js";
import { createSheetsApiTransport } from "../../src/sheets/transport.js";

const SLOW_MS = 30_000;

/**
 * Google's hosts take the request, then answer 30 seconds later. `seen`
 * resolves when the first request arrives; `requests` counts them.
 */
function slowGoogle(): { requests: () => number; seen: Promise<void> } {
  let n = 0;
  let arrived = (): void => {};
  const seen = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const hosts = nock(
    /^https:\/\/([a-z0-9]+\.)?(googleapis|google)\.com(:443)?$/,
  ).persist();
  for (const scope of [hosts.get(() => true), hosts.post(() => true)]) {
    scope.delay(SLOW_MS).reply(() => {
      n++;
      arrived();
      return [200, {}];
    });
  }
  return { requests: () => n, seen };
}

/** Runs `call`, aborting its signal once Google has the request. */
async function aborted(
  google: { seen: Promise<void> },
  call: (signal: AbortSignal) => Promise<unknown>,
): Promise<{ error: unknown; ms: number }> {
  const controller = new AbortController();
  let abortedAt = 0;
  void google.seen.then(() => {
    abortedAt = Date.now();
    controller.abort();
  });
  try {
    await call(controller.signal);
    return { error: null, ms: 0 };
  } catch (error) {
    return { error, ms: Date.now() - abortedAt };
  }
}

beforeAll(() => nock.disableNetConnect());
afterEach(() => {
  nock.abortPendingRequests();
  nock.cleanAll();
});
afterAll(() => nock.enableNetConnect());

describe("an aborted signal ends the real HTTP request", () => {
  const gateway = createGoogleAuthGateway();
  const window = {
    timeMin: "2026-12-01T07:00:00Z",
    timeMax: "2026-12-01T08:00:00Z",
  };
  const target = { accessToken: "tok", spreadsheetId: "sp1" };

  const cases: [string, (signal: AbortSignal) => Promise<unknown>][] = [
    [
      "token refresh",
      (signal) =>
        gateway.refreshAccessToken({
          clientId: "cid",
          clientSecret: "sec",
          refreshToken: "1//r",
          signal,
        }),
    ],
    [
      "code exchange",
      (signal) =>
        gateway.exchangeCode({
          clientId: "cid",
          clientSecret: "sec",
          code: "c",
          codeVerifier: "v",
          redirectUri: "https://app.example.com/cb",
          signal,
        }),
    ],
    [
      "ID-token certificate fetch",
      (signal) =>
        gateway.verifyIdToken({ idToken: "a.b.c", clientId: "cid", signal }),
    ],
    ["token revoke", (signal) => gateway.revokeToken("1//r", { signal })],
    [
      "gmail send",
      (signal) =>
        createGmailApiTransport().send({
          accessToken: "tok",
          raw: Buffer.from("Subject: hi\r\n\r\nhello"),
          threadId: null,
          signal,
        }),
    ],
    [
      "calendar free/busy",
      (signal) =>
        createCalendarApiTransport().freeBusy({
          accessToken: "tok",
          ...window,
          emails: ["a@example.com"],
          signal,
        }),
    ],
    [
      "sheets read",
      (signal) =>
        createSheetsApiTransport().valuesGet({
          ...target,
          range: "A1",
          valueRenderOption: "FORMATTED_VALUE",
          signal,
        }),
    ],
    [
      "sheets append",
      (signal) =>
        createSheetsApiTransport().valuesAppend({
          ...target,
          range: "A1",
          values: [["x"]],
          valueInputOption: "RAW",
          insertDataOption: "INSERT_ROWS",
          signal,
        }),
    ],
  ];

  it.each(cases)("%s", async (_name, call) => {
    const google = slowGoogle();
    const { error, ms } = await aborted(google, call);
    // The request reached (intercepted) Google, hung, and ended at the abort.
    expect(google.requests()).toBe(1);
    expect(error).not.toBeNull();
    expect(ms).toBeLessThan(5_000);
  });

  it("service-account token request, through the deadline itself", async () => {
    slowGoogle();
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const source = createServiceAccountTokenSource({
      clientEmail: "svc@example.iam.gserviceaccount.com",
      privateKey: privateKey
        .export({ type: "pkcs8", format: "pem" })
        .toString(),
      services: ["sheets"],
      requestTimeoutMs: 200,
    });
    const started = Date.now();
    await expect(source.getAccessToken()).rejects.toMatchObject({
      code: "google_timeout",
      operation: "service_account.token",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("the deadline's own error wins over the aborted request's", async () => {
    slowGoogle();
    const err = await withDeadline("oauth.revoke_token", 200, (s) =>
      gateway.revokeToken("1//r", { signal: s }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleTimeoutError);
  });
});
