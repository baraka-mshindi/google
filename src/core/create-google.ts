import { createAuthUrl } from "./oauth/auth-url.js";
import { handleCallback } from "./oauth/callback.js";
import { createSignInUrl, handleSignInCallback } from "./oauth/sign-in.js";
import type { SignInResult } from "./oauth/sign-in.js";
import { createGoogleAuthGateway } from "./oauth/google-gateway.js";
import type { OAuthGateway } from "./oauth/gateway.js";
import type { KeyProvider } from "./crypto/key-provider.js";
import { boundGateway, resolveRequestTimeoutMs } from "./deadline.js";
import { InvalidConfigError } from "./errors.js";
import { createEmitter } from "./events.js";
import type { Emit, GoogleEvent } from "./events.js";
import { createClientsApi } from "./clients.js";
import type { ClientsApi } from "./clients.js";
import type { GoogleService } from "./scopes.js";
import type { CredentialStore } from "./store.js";
import { createTokenManager } from "./tokens.js";
import type { TokenManager } from "./tokens.js";
import { createConnectionsApi } from "./connections.js";
import type { ConnectionsApi } from "./connections.js";
import type { ConnectionView, Logger } from "./types.js";

export type CreateGoogleOptions = {
  store: CredentialStore;
  keyProvider: KeyProvider;
  callbackUrl: string;
  /**
   * Redirect URI for sign-in (createSignInUrl / handleSignInCallback). Must
   * differ from `callbackUrl`; each tenant registers both in its Google client.
   */
  signInCallbackUrl?: string;
  onEvent?: (e: GoogleEvent) => void | Promise<void>;
  logger?: Logger;
  redactRecipients?: boolean;
  oauthGateway?: OAuthGateway;
  /**
   * How long one request to Google may take, in milliseconds (default 10 000).
   * Applies to every call: token refresh, code exchange, ID-token verification,
   * revoke, and the Gmail, Calendar and Sheets API calls made through this
   * instance. When it runs out the call throws `GoogleTimeoutError`
   * (`google_timeout`), or the outcome-unknown error for a Gmail send or a
   * Sheets `append` / `batch`, which may have reached Google. A timeout never
   * changes a connection's status.
   */
  requestTimeoutMs?: number;
  now?: () => Date;
};

export type OAuthApi = {
  createAuthUrl(p: {
    tenantId: string;
    actorId: string;
    services: GoogleService[];
    intendedEmail?: string;
    connectionId?: string;
  }): Promise<{ url: string; expiresAt: Date }>;
  handleCallback(p: {
    code?: string;
    state?: string;
    error?: string;
  }): Promise<{
    connection: ConnectionView;
    tenantId: string;
    actorId: string;
    created: boolean;
  }>;
  /**
   * Starts a Google sign-in for a tenant: identity scopes only, no offline
   * access. `intendedEmail` is sent as `login_hint` and enforced on callback.
   */
  createSignInUrl(p: {
    tenantId: string;
    intendedEmail?: string;
  }): Promise<{ url: string; expiresAt: Date }>;
  /**
   * Finishes a sign-in and returns the verified identity with its ID token.
   * Stores no connection and no token.
   */
  handleSignInCallback(p: {
    code?: string;
    state?: string;
    error?: string;
  }): Promise<SignInResult>;
  purgeExpiredStates(): Promise<number>;
};

export const internals: unique symbol = Symbol.for("mshindi-google.internals");

export type Internals = {
  store: CredentialStore;
  keyProvider: KeyProvider;
  emit: Emit;
  now: () => Date;
  callbackUrl: string;
  logger?: Logger;
  gateway: OAuthGateway;
  tokens: TokenManager;
  requestTimeoutMs: number;
};

export type GoogleCore = {
  clients: ClientsApi;
  oauth: OAuthApi;
  connections: ConnectionsApi;
  [internals]: Internals;
};

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function assertCallbackUrl(raw: string, name = "callbackUrl"): void {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new InvalidConfigError(`${name} must be a valid URL`);
  }
  const ok =
    u.protocol === "https:" ||
    (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname));
  if (!ok) {
    throw new InvalidConfigError(
      `${name} must use https (http is allowed only for localhost, 127.0.0.1 and [::1])`,
    );
  }
}

export function createGoogle(opts: CreateGoogleOptions): GoogleCore {
  assertCallbackUrl(opts.callbackUrl);
  const signInCallbackUrl = opts.signInCallbackUrl || undefined;
  if (signInCallbackUrl) {
    assertCallbackUrl(signInCallbackUrl, "signInCallbackUrl");
    // One URL for both would let a code issued for one flow reach the other.
    if (signInCallbackUrl === opts.callbackUrl) {
      throw new InvalidConfigError(
        "signInCallbackUrl must differ from callbackUrl",
      );
    }
  }
  const now = opts.now ?? (() => new Date());
  const emit = createEmitter({
    ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
    store: opts.store,
    ...(opts.logger ? { logger: opts.logger } : {}),
    redactRecipients: opts.redactRecipients ?? false,
  });
  const requestTimeoutMs = resolveRequestTimeoutMs(opts.requestTimeoutMs);
  // Bound here, below every caller: the token manager's single-flight wraps
  // this gateway, so a timed-out refresh ends its flight instead of parking
  // later callers on it.
  const gateway = boundGateway(
    opts.oauthGateway ?? createGoogleAuthGateway(),
    requestTimeoutMs,
  );
  const tokens = createTokenManager({
    store: opts.store,
    keyProvider: opts.keyProvider,
    gateway,
    emit,
    now,
    ...(opts.logger ? { logger: opts.logger } : {}),
  });

  const clients = createClientsApi({
    store: opts.store,
    keyProvider: opts.keyProvider,
    emit,
    now,
    tokens: () => tokens,
  });

  const signInDeps = {
    store: opts.store,
    keyProvider: opts.keyProvider,
    emit,
    now,
    signInCallbackUrl,
    gateway,
  };

  return {
    clients,
    oauth: {
      createSignInUrl: (p) => createSignInUrl(signInDeps, p),
      handleSignInCallback: (p) => handleSignInCallback(signInDeps, p),
      createAuthUrl: (p) =>
        createAuthUrl(
          {
            store: opts.store,
            keyProvider: opts.keyProvider,
            now,
            callbackUrl: opts.callbackUrl,
          },
          p,
        ),
      handleCallback: (p) =>
        handleCallback(
          {
            store: opts.store,
            keyProvider: opts.keyProvider,
            emit,
            now,
            callbackUrl: opts.callbackUrl,
            gateway,
            tokens,
            ...(opts.logger ? { logger: opts.logger } : {}),
          },
          p,
        ),
      purgeExpiredStates: () => opts.store.deleteExpiredOAuthStates(now()),
    },
    connections: createConnectionsApi({
      store: opts.store,
      keyProvider: opts.keyProvider,
      gateway,
      tokens,
      emit,
      now,
      ...(opts.logger ? { logger: opts.logger } : {}),
    }),
    [internals]: {
      store: opts.store,
      keyProvider: opts.keyProvider,
      emit,
      now,
      callbackUrl: opts.callbackUrl,
      ...(opts.logger ? { logger: opts.logger } : {}),
      gateway,
      tokens,
      requestTimeoutMs,
    },
  };
}
