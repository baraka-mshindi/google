export const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";

/**
 * Thrown by a gateway when Google reports `invalid_grant` (refresh token
 * revoked/expired). The core maps it to ConnectionRevokedError; callers of
 * createGoogle never see it.
 */
export class InvalidGrantError extends Error {
  constructor(message = "invalid_grant") {
    super(message);
    this.name = "InvalidGrantError";
  }
}

/**
 * Every method may be handed a `signal`. The core aborts it when
 * `requestTimeoutMs` runs out; a gateway should pass it to its HTTP client so
 * the abandoned request is torn down. Ignoring it is safe: the caller has
 * already been given a `GoogleTimeoutError`.
 */
export interface OAuthGateway {
  exchangeCode(p: {
    clientId: string;
    clientSecret: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
    signal?: AbortSignal;
  }): Promise<{
    refreshToken: string | null;
    accessToken: string;
    expiresAt: Date;
    scopes: string[];
    idToken: string;
  }>;
  verifyIdToken(p: {
    idToken: string;
    clientId: string;
    signal?: AbortSignal;
  }): Promise<{
    sub: string;
    email: string;
    emailVerified: boolean;
    hd: string | null;
    /** Present only when the `profile` scope was granted (sign-in). */
    name?: string | null;
    picture?: string | null;
  }>;
  /** Throws InvalidGrantError on `invalid_grant`. */
  refreshAccessToken(p: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    signal?: AbortSignal;
  }): Promise<{ accessToken: string; expiresAt: Date }>;
  revokeToken(token: string, opts?: { signal?: AbortSignal }): Promise<void>;
}
