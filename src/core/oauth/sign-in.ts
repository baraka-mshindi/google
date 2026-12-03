import { buildAad, decryptValue, encryptValue } from "../crypto/envelope.js";
import type { KeyProvider } from "../crypto/key-provider.js";
import {
  InvalidConfigError,
  InvalidOAuthStateError,
  OAuthClientNotConfiguredError,
  OAuthConsentDeniedError,
  UnexpectedAccountError,
} from "../errors.js";
import type { Emit } from "../events.js";
import { SERVICE_SCOPES } from "../scopes.js";
import type { CredentialStore } from "../store.js";
import type { OAuthStateRecord } from "../types.js";
import { STATE_TTL_MS } from "./auth-url.js";
import { AUTH_ENDPOINT } from "./gateway.js";
import type { OAuthGateway } from "./gateway.js";
import { codeChallenge, randomToken, sha256 } from "./pkce.js";

/** Identity only: no service scope, so no API access and no refresh token. */
export const SIGN_IN_SCOPES: readonly string[] = ["openid", "email", "profile"];

/** Nobody is signed in yet when a sign-in starts, so its state has no actor. */
const SIGN_IN_ACTOR = "sign-in";

const ALL_SERVICE_SCOPES = new Set<string>(
  Object.values(SERVICE_SCOPES).flat(),
);

/**
 * A state made by createSignInUrl. Connect states always carry at least one
 * service scope (createAuthUrl requires a service), sign-in states never do.
 */
export function isSignInState(state: OAuthStateRecord): boolean {
  return (
    state.actorId === SIGN_IN_ACTOR &&
    state.connectionId === null &&
    !state.scopes.some((s) => ALL_SERVICE_SCOPES.has(s))
  );
}

export type SignInDeps = {
  store: CredentialStore;
  keyProvider: KeyProvider;
  emit: Emit;
  now: () => Date;
  signInCallbackUrl: string | undefined;
  gateway: OAuthGateway;
};

export type SignInIdentity = {
  sub: string;
  /** Verified by Google, trimmed and lower-cased. */
  email: string;
  hostedDomain: string | null;
  name: string | null;
  picture: string | null;
};

export type SignInResult = {
  tenantId: string;
  /** The Google ID token, already verified for this tenant's client. */
  idToken: string;
  identity: SignInIdentity;
};

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

function requireCallbackUrl(deps: SignInDeps): string {
  if (!deps.signInCallbackUrl) {
    throw new InvalidConfigError(
      "signInCallbackUrl must be set in createGoogle to use sign-in",
    );
  }
  return deps.signInCallbackUrl;
}

export async function createSignInUrl(
  deps: SignInDeps,
  p: { tenantId: string; intendedEmail?: string },
): Promise<{ url: string; expiresAt: Date }> {
  const redirectUri = requireCallbackUrl(deps);
  if (!p.tenantId) throw new InvalidConfigError("tenantId must be non-empty");

  const client = await deps.store.getOAuthClient(p.tenantId);
  if (!client) {
    throw new OAuthClientNotConfiguredError(undefined, {
      tenantId: p.tenantId,
    });
  }

  const intendedEmail = p.intendedEmail?.trim().toLowerCase() || null;
  const state = randomToken();
  const verifier = randomToken();
  const stateHash = sha256(state);
  const codeVerifier = await encryptValue(
    verifier,
    buildAad({
      tenantId: p.tenantId,
      record: "oauth_state",
      recordId: hex(stateHash),
      field: "code_verifier",
    }),
    deps.keyProvider,
  );
  const expiresAt = new Date(deps.now().getTime() + STATE_TTL_MS);

  await deps.store.insertOAuthState({
    stateHash,
    tenantId: p.tenantId,
    actorId: SIGN_IN_ACTOR,
    intendedEmail,
    connectionId: null,
    scopes: [...SIGN_IN_SCOPES],
    codeVerifier,
    expiresAt,
  });

  const url = new URL(AUTH_ENDPOINT);
  const q = url.searchParams;
  q.set("client_id", client.clientId);
  q.set("redirect_uri", redirectUri);
  q.set("response_type", "code");
  q.set("scope", SIGN_IN_SCOPES.join(" "));
  q.set("state", state);
  q.set("prompt", "select_account");
  q.set("code_challenge", codeChallenge(verifier));
  q.set("code_challenge_method", "S256");
  if (intendedEmail) q.set("login_hint", intendedEmail);
  if (client.hostedDomain) q.set("hd", client.hostedDomain);

  return { url: url.toString(), expiresAt };
}

/**
 * Finishes a sign-in: exchanges the code with the tenant's client secret,
 * which never leaves this function, and returns who signed in.
 *
 * Nothing is stored and nothing is revoked. Revoking the access token would
 * revoke the person's whole grant to this client, and with it any mailbox
 * they connected; the token carries identity scopes only and is dropped.
 */
export async function handleSignInCallback(
  deps: SignInDeps,
  p: { code?: string; state?: string; error?: string },
): Promise<SignInResult> {
  const redirectUri = requireCallbackUrl(deps);

  // 1. Consume the state first, whatever else is wrong with the callback.
  if (typeof p.state !== "string" || p.state.length === 0) {
    throw new InvalidOAuthStateError();
  }
  const stateHash = hex(sha256(p.state));
  const state = await deps.store.consumeOAuthState(stateHash, deps.now());
  if (!state || !isSignInState(state)) throw new InvalidOAuthStateError();
  const { tenantId } = state;

  // 2. Sign-in cancelled / malformed callback.
  if (p.error) throw new OAuthConsentDeniedError(undefined, { tenantId });
  if (typeof p.code !== "string" || p.code.length === 0) {
    throw new InvalidOAuthStateError(undefined, { tenantId });
  }

  // 3. Client comes from the state's tenant, never from input.
  const client = await deps.store.getOAuthClient(tenantId);
  if (!client) {
    throw new OAuthClientNotConfiguredError(undefined, { tenantId });
  }
  const clientSecret = await decryptValue(
    client.clientSecret,
    buildAad({
      tenantId,
      record: "oauth_client",
      recordId: tenantId,
      field: "client_secret",
    }),
    deps.keyProvider,
  );
  const codeVerifier = await decryptValue(
    state.codeVerifier,
    buildAad({
      tenantId,
      record: "oauth_state",
      recordId: stateHash,
      field: "code_verifier",
    }),
    deps.keyProvider,
  );

  // 4. Exchange the code, then verify the ID token it came with.
  const tokens = await deps.gateway.exchangeCode({
    clientId: client.clientId,
    clientSecret,
    code: p.code,
    codeVerifier,
    redirectUri,
  });
  const id = await deps.gateway.verifyIdToken({
    idToken: tokens.idToken,
    clientId: client.clientId,
  });
  if (typeof id.email !== "string" || id.emailVerified !== true) {
    throw new UnexpectedAccountError(undefined, { tenantId });
  }
  const email = id.email.trim().toLowerCase();

  // 5. Hosted domain.
  const hostedDomain = (id.hd ?? "").trim().toLowerCase() || null;
  if (
    client.hostedDomain &&
    hostedDomain !== client.hostedDomain.toLowerCase()
  ) {
    throw new UnexpectedAccountError(undefined, { tenantId });
  }

  // 6. Intended account.
  if (state.intendedEmail && email !== state.intendedEmail) {
    throw new UnexpectedAccountError(undefined, { tenantId });
  }

  await deps.emit({
    type: "sign_in.completed",
    tenantId,
    googleSub: id.sub,
    email,
    at: deps.now(),
  });

  return {
    tenantId,
    idToken: tokens.idToken,
    identity: {
      sub: id.sub,
      email,
      hostedDomain,
      name: id.name ?? null,
      picture: id.picture ?? null,
    },
  };
}
