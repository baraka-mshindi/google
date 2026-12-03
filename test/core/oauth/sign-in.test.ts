import { beforeEach, describe, expect, it } from "vitest";
import {
  InvalidConfigError,
  InvalidOAuthStateError,
  OAuthClientNotConfiguredError,
  OAuthConsentDeniedError,
  UnexpectedAccountError,
} from "../../../src/core/errors.js";
import { createGoogle } from "../../../src/core/create-google.js";
import type { GoogleEvent } from "../../../src/core/events.js";
import { sha256 } from "../../../src/core/oauth/pkce.js";
import { FakeGoogleOAuth } from "../../../src/testing/fake-google-oauth.js";
import { InMemoryStore } from "../../../src/testing/in-memory-store.js";
import { LocalKeyProvider } from "../../../src/testing/local-key-provider.js";

const CLIENT_ID = "123-abc.apps.googleusercontent.com";
const SECRET = "GOCSPX-abcdx7Qa";
const cfg = { actorId: "admin1", clientId: CLIENT_ID, clientSecret: SECRET };
const CONNECT_CB = "https://app.example.com/cb";
const SIGN_IN_CB = "https://app.example.com/sign-in/cb";

type Account = Parameters<FakeGoogleOAuth["consent"]>[1];

let store: InMemoryStore;
let fake: FakeGoogleOAuth;
let events: GoogleEvent[];
let clock: Date;
let g: ReturnType<typeof createGoogle>;
const now = () => clock;

const amina: Account = {
  sub: "s1",
  email: "Amina@Northwind.example",
  hd: "northwind.example",
  name: "Amina Otieno",
  picture: "https://lh3.example/amina.png",
};

const build = (signInCallbackUrl: string | undefined = SIGN_IN_CB) =>
  createGoogle({
    store,
    keyProvider: new LocalKeyProvider(),
    callbackUrl: CONNECT_CB,
    ...(signInCallbackUrl ? { signInCallbackUrl } : {}),
    oauthGateway: fake,
    onEvent: (e) => {
      events.push(e);
    },
    now,
  });

const signIn = async (
  account: Account,
  opts: { tenantId?: string; intendedEmail?: string } = {},
) => {
  const { url } = await g.oauth.createSignInUrl({
    tenantId: opts.tenantId ?? "t1",
    ...(opts.intendedEmail ? { intendedEmail: opts.intendedEmail } : {}),
  });
  const { code, state } = fake.consent(url, account);
  return g.oauth.handleSignInCallback({ code, state });
};

beforeEach(async () => {
  store = new InMemoryStore();
  clock = new Date("2026-01-01T00:00:00Z");
  fake = new FakeGoogleOAuth({ now });
  events = [];
  g = build();
  await g.clients.configure({
    ...cfg,
    tenantId: "t1",
    hostedDomain: "northwind.example",
  });
  await g.clients.configure({ ...cfg, tenantId: "t2" });
  events.length = 0;
});

describe("oauth.createSignInUrl", () => {
  it("asks for identity only, with PKCE and the sign-in redirect URI", async () => {
    const { url, expiresAt } = await g.oauth.createSignInUrl({
      tenantId: "t1",
      intendedEmail: " Amina@Northwind.example ",
    });
    const q = new URL(url).searchParams;

    expect(q.get("client_id")).toBe(CLIENT_ID);
    expect(q.get("redirect_uri")).toBe(SIGN_IN_CB);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("scope")).toBe("openid email profile");
    expect(q.get("prompt")).toBe("select_account");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(q.get("state")).toMatch(/^[\w-]{43}$/);
    expect(q.get("login_hint")).toBe("amina@northwind.example");
    expect(q.get("hd")).toBe("northwind.example");
    // Sign-in never asks for offline access: no refresh token is wanted.
    expect(q.has("access_type")).toBe(false);
    expect(expiresAt).toEqual(new Date("2026-01-01T00:10:00Z"));
  });

  it("omits login_hint and hd when there is neither", async () => {
    const { url } = await g.oauth.createSignInUrl({ tenantId: "t2" });
    const q = new URL(url).searchParams;
    expect(q.has("login_hint")).toBe(false);
    expect(q.has("hd")).toBe(false);
  });

  it("needs signInCallbackUrl", async () => {
    g = build("");
    await expect(
      g.oauth.createSignInUrl({ tenantId: "t1" }),
    ).rejects.toBeInstanceOf(InvalidConfigError);
  });

  it("rejects a non-https signInCallbackUrl at construction", () => {
    expect(() => build("http://app.example.com/sign-in/cb")).toThrow(
      InvalidConfigError,
    );
  });

  it("rejects a signInCallbackUrl equal to callbackUrl", () => {
    expect(() => build(CONNECT_CB)).toThrow(InvalidConfigError);
  });

  it("rejects an empty tenantId", async () =>
    await expect(
      g.oauth.createSignInUrl({ tenantId: "" }),
    ).rejects.toBeInstanceOf(InvalidConfigError));

  it("fails for a tenant with no client", async () =>
    await expect(
      g.oauth.createSignInUrl({ tenantId: "nope" }),
    ).rejects.toBeInstanceOf(OAuthClientNotConfiguredError));
});

describe("oauth.handleSignInCallback", () => {
  it("returns the verified identity and the ID token", async () => {
    const result = await signIn(amina);

    expect(result).toEqual({
      tenantId: "t1",
      idToken: expect.stringMatching(/^fake-id\./),
      identity: {
        sub: "s1",
        email: "amina@northwind.example",
        hostedDomain: "northwind.example",
        name: "Amina Otieno",
        picture: "https://lh3.example/amina.png",
      },
    });
  });

  it("gives null name and picture when Google sends none", async () => {
    const { identity } = await signIn(
      { sub: "s2", email: "b@gmail.com" },
      { tenantId: "t2" },
    );
    expect(identity).toEqual({
      sub: "s2",
      email: "b@gmail.com",
      hostedDomain: null,
      name: null,
      picture: null,
    });
  });

  it("stores no connection and no refresh token, and revokes nothing", async () => {
    await signIn(amina);

    expect(await store.listConnections("t1")).toEqual([]);
    // Revoking a token revokes the whole grant, which would also disconnect a
    // mailbox the same person connected with this client.
    expect(fake.revoked).toEqual([]);
  });

  it("emits sign_in.completed without tokens or secrets", async () => {
    const { idToken } = await signIn(amina);

    expect(events).toEqual([
      {
        type: "sign_in.completed",
        tenantId: "t1",
        googleSub: "s1",
        email: "amina@northwind.example",
        at: clock,
      },
    ]);
    const dump = JSON.stringify(events);
    expect(dump).not.toContain(idToken);
    expect(dump).not.toContain("GOCSPX");
    expect(dump).not.toContain("ya29.");
  });

  it("consumes the state: a replay fails", async () => {
    const { url } = await g.oauth.createSignInUrl({ tenantId: "t1" });
    const { code, state } = fake.consent(url, amina);
    await g.oauth.handleSignInCallback({ code, state });

    await expect(
      g.oauth.handleSignInCallback({ code, state }),
    ).rejects.toBeInstanceOf(InvalidOAuthStateError);
  });

  it.each([undefined, "", "unknown-state"])(
    "rejects state %j",
    async (state) =>
      await expect(
        g.oauth.handleSignInCallback({ code: "c", state }),
      ).rejects.toBeInstanceOf(InvalidOAuthStateError),
  );

  it("rejects an expired state", async () => {
    const { url } = await g.oauth.createSignInUrl({ tenantId: "t1" });
    const { code, state } = fake.consent(url, amina);
    clock = new Date("2026-01-01T00:10:01Z");

    await expect(
      g.oauth.handleSignInCallback({ code, state }),
    ).rejects.toBeInstanceOf(InvalidOAuthStateError);
  });

  it("maps a Google error to OAuthConsentDeniedError and still consumes the state", async () => {
    const { url } = await g.oauth.createSignInUrl({ tenantId: "t1" });
    const { code, state } = fake.consent(url, amina);

    await expect(
      g.oauth.handleSignInCallback({ state, error: "access_denied" }),
    ).rejects.toBeInstanceOf(OAuthConsentDeniedError);
    await expect(
      g.oauth.handleSignInCallback({ code, state }),
    ).rejects.toBeInstanceOf(InvalidOAuthStateError);
  });

  it("rejects a missing code", async () => {
    const { url } = await g.oauth.createSignInUrl({ tenantId: "t1" });
    const { state } = fake.consent(url, amina);
    await expect(
      g.oauth.handleSignInCallback({ state }),
    ).rejects.toBeInstanceOf(InvalidOAuthStateError);
  });

  it("rejects an unverified email", async () =>
    await expect(
      signIn({ ...amina, emailVerified: false }),
    ).rejects.toBeInstanceOf(UnexpectedAccountError));

  it("rejects an account outside the tenant's hosted domain", async () =>
    await expect(
      signIn({ sub: "s9", email: "x@gmail.com", hd: null }),
    ).rejects.toBeInstanceOf(UnexpectedAccountError));

  it("rejects an account other than the intended one", async () =>
    await expect(
      signIn(amina, { intendedEmail: "someone.else@northwind.example" }),
    ).rejects.toBeInstanceOf(UnexpectedAccountError));

  it("accepts the intended account whatever its capitals", async () => {
    const { identity } = await signIn(amina, {
      intendedEmail: "AMINA@northwind.example",
    });
    expect(identity.email).toBe("amina@northwind.example");
  });

  it("fails when the tenant's client is gone by the time of the callback", async () => {
    const { url } = await g.oauth.createSignInUrl({ tenantId: "t1" });
    const { code, state } = fake.consent(url, amina);
    // Move the pending state to a store that has no client for the tenant.
    const pending = (await store.consumeOAuthState(
      Buffer.from(sha256(state)).toString("hex"),
      now(),
    ))!;
    store = new InMemoryStore();
    await store.insertOAuthState(pending);

    await expect(
      build().oauth.handleSignInCallback({ code, state }),
    ).rejects.toBeInstanceOf(OAuthClientNotConfiguredError);
  });
});

describe("sign-in and connect states cannot be swapped", () => {
  it("handleCallback refuses a sign-in state", async () => {
    const { url } = await g.oauth.createSignInUrl({ tenantId: "t1" });
    const { code, state } = fake.consent(url, amina);

    await expect(
      g.oauth.handleCallback({ code, state }),
    ).rejects.toBeInstanceOf(InvalidOAuthStateError);
    expect(fake.calls).toEqual([]);
    expect(await store.listConnections("t1")).toEqual([]);
  });

  it("handleSignInCallback refuses a connect state", async () => {
    const { url } = await g.oauth.createAuthUrl({
      tenantId: "t1",
      actorId: "u1",
      services: ["gmail"],
    });
    const { code, state } = fake.consent(url, amina);

    await expect(
      g.oauth.handleSignInCallback({ code, state }),
    ).rejects.toBeInstanceOf(InvalidOAuthStateError);
    expect(fake.calls).toEqual([]);
  });
});
