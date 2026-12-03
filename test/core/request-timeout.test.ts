import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCalendar } from "../../src/calendar/service.js";
import type { CalendarTransport } from "../../src/calendar/transport.js";
import { createGoogle, internals } from "../../src/core/create-google.js";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  withDeadline,
} from "../../src/core/deadline.js";
import {
  GoogleLibError,
  GoogleTimeoutError,
  InvalidConfigError,
} from "../../src/core/errors.js";
import type { GoogleEvent } from "../../src/core/events.js";
import { createServiceAccountTokenSource } from "../../src/core/service-account.js";
import { createGmail } from "../../src/gmail/send.js";
import {
  createServiceAccountSheets,
  createSheets,
} from "../../src/sheets/service.js";
import type { SheetsTransport } from "../../src/sheets/transport.js";
import { CaptureTransport } from "../../src/testing/capture-transport.js";
import { FakeGoogleOAuth } from "../../src/testing/fake-google-oauth.js";
import { FakeSheets } from "../../src/testing/fake-sheets.js";
import { InMemoryStore } from "../../src/testing/in-memory-store.js";
import { LocalKeyProvider } from "../../src/testing/local-key-provider.js";
import { StaticTokenSource } from "../../src/testing/static-token-source.js";
import { fakePem } from "./fixtures/fake-pem.js";

const cfg = {
  tenantId: "t1",
  actorId: "admin1",
  clientId: "123-abc.apps.googleusercontent.com",
  clientSecret: "GOCSPX-abcdx7Qa",
};
const FAKE_PEM = fakePem("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC-not-a-real-key");
const support = {
  sub: "s1",
  email: "support@northwind.example",
  hd: "northwind.example",
};

let store: InMemoryStore;
let keyProvider: LocalKeyProvider;
let fake: FakeGoogleOAuth;
let events: GoogleEvent[];
let warnings: string[];
let g: ReturnType<typeof createGoogle>;
let connId: string;

const make = (requestTimeoutMs?: number) =>
  createGoogle({
    store,
    keyProvider,
    callbackUrl: "https://app.example.com/cb",
    signInCallbackUrl: "https://app.example.com/sign-in/cb",
    oauthGateway: fake,
    onEvent: (e) => {
      events.push(e);
    },
    logger: { warn: (m) => warnings.push(m), error: () => {} },
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
  });

const consent = async () => {
  const { url } = await g.oauth.createAuthUrl({
    tenantId: "t1",
    actorId: "u1",
    services: ["gmail", "calendar", "sheets"],
  });
  return fake.consent(url, support);
};

const calls = (method: string) =>
  fake.calls.filter((c) => c.method === method).length;

/**
 * Lets real I/O (store, crypto, a first dynamic import) run until `cond` holds;
 * timers stay frozen. Bounded by wall-clock time, not by a number of turns: a
 * cold import of an optional peer outlasts thousands of empty loop turns.
 */
const until = async (cond: () => boolean): Promise<void> => {
  const giveUpAt = Date.now() + 10_000;
  while (!cond() && Date.now() < giveUpAt) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(cond()).toBe(true);
};

/** Starts `run`, waits for `started`, then lets `ms` of fake time pass. */
const afterMs = async <T>(
  run: () => Promise<T>,
  started: () => boolean,
  ms: number,
): Promise<unknown> => {
  const outcome = run().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await until(started);
  await vi.advanceTimersByTimeAsync(ms);
  // Awaited outright: what follows the timeout (events, store writes) may take
  // real I/O turns, so "settled by the next turn" would be a guess.
  const settled = await outcome;
  return "error" in settled ? settled.error : settled.value;
};

const expectTimeout = (err: unknown, operation: string, timeoutMs: number) => {
  expect(err).toBeInstanceOf(GoogleTimeoutError);
  expect(err).toBeInstanceOf(GoogleLibError);
  expect(err).toMatchObject({ code: "google_timeout", operation, timeoutMs });
};

const status = async () => (await g.connections.get("t1", connId)).status;
const revokedEvents = () =>
  events.filter((e) => e.type === "connection.revoked");

beforeEach(async () => {
  store = new InMemoryStore();
  keyProvider = new LocalKeyProvider();
  fake = new FakeGoogleOAuth();
  events = [];
  warnings = [];
  g = make();
  await g.clients.configure(cfg);
  const { code, state } = await consent();
  connId = (await g.oauth.handleCallback({ code, state })).connection.id;
  events.length = 0;
  fake.calls.length = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("requestTimeoutMs", () => {
  it("defaults to 10 seconds", () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(10_000);
    expect(g[internals].requestTimeoutMs).toBe(10_000);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])(
    "rejects %s",
    (bad) => {
      expect(() => make(bad)).toThrow(InvalidConfigError);
    },
  );

  it("is honoured when set", async () => {
    g = make(5_000);
    fake.stall("refreshAccessToken");
    const run = () =>
      g[internals].tokens.getAccessToken("t1", connId, { forceRefresh: true });
    const started = () => calls("refreshAccessToken") === 1;
    const outcome = run().catch((e: unknown) => e);
    await until(started);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(
      await Promise.race([
        outcome,
        new Promise((resolve) => setImmediate(() => resolve("pending"))),
      ]),
    ).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expectTimeout(await outcome, "oauth.refresh_token", 5_000);
  });
});

describe("withDeadline", () => {
  it("returns the result and leaves no timer behind", async () => {
    await expect(withDeadline("op", 1_000, async () => "ok")).resolves.toBe(
      "ok",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes a failure through unchanged, including a synchronous throw", async () => {
    const boom = new Error("boom");
    await expect(
      withDeadline("op", 1_000, () => Promise.reject(boom)),
    ).rejects.toBe(boom);
    await expect(
      withDeadline("op", 1_000, () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts the signal it handed out when the deadline passes", async () => {
    let signal: AbortSignal | undefined;
    const outcome = withDeadline("op", 1_000, (s) => {
      signal = s;
      return new Promise<never>(() => {});
    }).catch((e: unknown) => e);
    await until(() => signal !== undefined);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expectTimeout(await outcome, "op", 1_000);
    expect(signal!.aborted).toBe(true);
  });
});

describe("token refresh that never answers", () => {
  const refresh = () =>
    g[internals].tokens.getAccessToken("t1", connId, { forceRefresh: true });

  it("throws google_timeout and leaves the connection active", async () => {
    fake.stall("refreshAccessToken");
    const err = await afterMs(
      refresh,
      () => calls("refreshAccessToken") === 1,
      10_000,
    );
    expectTimeout(err, "oauth.refresh_token", 10_000);
    expect(await status()).toBe("active");
    expect(revokedEvents()).toEqual([]);
  });

  it("frees the single flight: the next call asks Google again and succeeds", async () => {
    fake.stall("refreshAccessToken");
    const both = Promise.all([
      refresh().catch((e: unknown) => e),
      refresh().catch((e: unknown) => e),
    ]);
    await until(() => calls("refreshAccessToken") === 1);
    await vi.advanceTimersByTimeAsync(10_000);
    for (const err of await both) {
      expectTimeout(err, "oauth.refresh_token", 10_000);
    }
    expect(calls("refreshAccessToken")).toBe(1);

    fake.stall("refreshAccessToken", false);
    const { accessToken } = await refresh();
    expect(accessToken).toMatch(/^ya29\./);
    expect(calls("refreshAccessToken")).toBe(2);
  });
});

describe("OAuth callbacks that never answer", () => {
  it("connect: a stalled code exchange throws google_timeout", async () => {
    const { code, state } = await consent();
    fake.stall("exchangeCode");
    const err = await afterMs(
      () => g.oauth.handleCallback({ code, state }),
      () => calls("exchangeCode") === 1,
      10_000,
    );
    expectTimeout(err, "oauth.exchange_code", 10_000);
  });

  it("connect: a stalled ID-token check throws google_timeout after revoking", async () => {
    const { code, state } = await consent();
    fake.stall("verifyIdToken");
    const err = await afterMs(
      () => g.oauth.handleCallback({ code, state }),
      () => calls("verifyIdToken") === 1,
      10_000,
    );
    expectTimeout(err, "oauth.verify_id_token", 10_000);
    expect(calls("revokeToken")).toBe(1);
  });

  it("sign-in: a stalled code exchange throws google_timeout", async () => {
    const { url } = await g.oauth.createSignInUrl({ tenantId: "t1" });
    const { code, state } = fake.consent(url, support);
    fake.stall("exchangeCode");
    const err = await afterMs(
      () => g.oauth.handleSignInCallback({ code, state }),
      () => calls("exchangeCode") === 1,
      10_000,
    );
    expectTimeout(err, "oauth.exchange_code", 10_000);
  });
});

describe("disconnect when Google's revoke never answers", () => {
  it("still disconnects locally and records googleRevoke: failed", async () => {
    fake.stall("revokeToken");
    const result = await afterMs(
      () =>
        g.connections.disconnect({
          tenantId: "t1",
          connectionId: connId,
          actorId: "u1",
        }),
      () => calls("revokeToken") === 1,
      10_000,
    );
    expect(result).toBeUndefined();
    const view = await g.connections.get("t1", connId);
    expect(view).toMatchObject({
      status: "revoked",
      statusReason: "disconnected",
    });
    expect(events).toMatchObject([
      { type: "connection.disconnected", googleRevoke: "failed" },
    ]);
    expect(warnings).toContain("google token revoke failed");
  });
});

describe("gmail.send", () => {
  const message = () => ({
    tenantId: "t1",
    connectionId: connId,
    actorId: "u1",
    to: ["jane@example.com"],
    subject: "Offer",
    text: "Hello",
  });

  it("a stalled token refresh throws google_timeout before anything is sent", async () => {
    const capture = new CaptureTransport();
    const sent = vi.spyOn(capture, "send");
    g[internals].tokens.evict(connId);
    fake.stall("refreshAccessToken");
    const err = await afterMs(
      () => createGmail(g, { transport: capture }).send(message()),
      () => calls("refreshAccessToken") === 1,
      10_000,
    );
    expectTimeout(err, "oauth.refresh_token", 10_000);
    expect(sent).not.toHaveBeenCalled();
    expect(events).toMatchObject([
      { type: "message.failed", errorCode: "google_timeout" },
    ]);
    expect(await status()).toBe("active");
  });

  it("a stalled send is outcome-unknown, attempted once, caused by the timeout", async () => {
    const capture = new CaptureTransport();
    const sent = vi.spyOn(capture, "send");
    capture.stall();
    const err = await afterMs(
      () => createGmail(g, { transport: capture }).send(message()),
      () => sent.mock.calls.length === 1,
      10_000,
    );
    expect(err).toMatchObject({
      code: "send_outcome_unknown",
      cause: { code: "google_timeout", name: "GoogleTimeoutError" },
    });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![0].signal?.aborted).toBe(true);
    expect(events).toMatchObject([
      { type: "message.failed", errorCode: "send_outcome_unknown" },
    ]);
    expect(await status()).toBe("active");
    expect(revokedEvents()).toEqual([]);
  });
});

describe("calendar and sheets calls that never answer", () => {
  const never = () => new Promise<never>(() => {});

  it("calendar: google_timeout, not retried", async () => {
    const get = vi.fn(never);
    const transport = { get } as unknown as CalendarTransport;
    const err = await afterMs(
      () =>
        createCalendar(g, { transport }).getEvent({
          tenantId: "t1",
          connectionId: connId,
          eventId: "e1",
        }),
      () => get.mock.calls.length === 1,
      60_000,
    );
    expectTimeout(err, "calendar.get", 10_000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(await status()).toBe("active");
  });

  const sheetsWith = (stalled: keyof SheetsTransport) => {
    const backing = new FakeSheets({
      spreadsheetId: "ss-1",
      tabs: [{ title: "Sheet1", rows: [["Name"]] }],
    });
    const spy = vi.spyOn(backing, stalled).mockImplementation(never);
    return { backing, spy };
  };

  it("sheets read: google_timeout carrying the ids", async () => {
    const { backing, spy } = sheetsWith("valuesGet");
    const sheet = createSheets(g, { transport: backing }).open({
      tenantId: "t1",
      connectionId: connId,
      spreadsheetId: "ss-1",
    });
    const err = await afterMs(
      () => sheet.getValues({ tab: "Sheet1" }),
      () => spy.mock.calls.length === 1,
      60_000,
    );
    expectTimeout(err, "sheets.valuesGet", 10_000);
    expect(err).toMatchObject({ tenantId: "t1", connectionId: connId });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("sheets append: outcome-unknown after exactly one call", async () => {
    const { backing, spy } = sheetsWith("valuesAppend");
    const sheet = createSheets(g, { transport: backing }).open({
      tenantId: "t1",
      connectionId: connId,
      spreadsheetId: "ss-1",
    });
    const err = await afterMs(
      () => sheet.append("Sheet1", [["Ann"]]),
      () => spy.mock.calls.length === 1,
      60_000,
    );
    expect(err).toMatchObject({
      code: "sheets_write_outcome_unknown",
      tenantId: "t1",
      cause: { code: "google_timeout" },
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("service-account sheets use the token source's timeout", async () => {
    const { backing, spy } = sheetsWith("valuesGet");
    const source = Object.assign(new StaticTokenSource(), {
      requestTimeoutMs: 2_000,
    });
    const sheet = createServiceAccountSheets(source, {
      transport: backing,
    }).open({ spreadsheetId: "ss-1" });
    const err = await afterMs(
      () => sheet.getValues({ tab: "Sheet1" }),
      () => spy.mock.calls.length === 1,
      2_000,
    );
    expectTimeout(err, "sheets.valuesGet", 2_000);
  });
});

describe("service-account token request that never answers", () => {
  it("throws google_timeout, then mints again on the next call", async () => {
    let stalled = true;
    const signals: (AbortSignal | undefined)[] = [];
    const source = createServiceAccountTokenSource({
      clientEmail: "svc@example.iam.gserviceaccount.com",
      privateKey: FAKE_PEM,
      services: ["sheets"],
      mint: (req) => {
        signals.push(req.signal);
        return stalled
          ? new Promise(() => {})
          : Promise.resolve({
              accessToken: "ya29.minted",
              expiresAt: Date.now() + 3_600_000,
            });
      },
    });
    expect(source.requestTimeoutMs).toBe(10_000);
    const err = await afterMs(
      () => source.getAccessToken(),
      () => signals.length === 1,
      10_000,
    );
    expectTimeout(err, "service_account.token", 10_000);
    expect(signals[0]?.aborted).toBe(true);

    stalled = false;
    expect(await source.getAccessToken()).toBe("ya29.minted");
    expect(signals).toHaveLength(2);
  });

  it("rejects an invalid requestTimeoutMs", () => {
    expect(() =>
      createServiceAccountTokenSource({
        clientEmail: "svc@example.iam.gserviceaccount.com",
        privateKey: FAKE_PEM,
        services: ["sheets"],
        requestTimeoutMs: 0,
      }),
    ).toThrow(InvalidConfigError);
  });
});
