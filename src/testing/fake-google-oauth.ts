import { AUTH_ENDPOINT, InvalidGrantError } from "../core/oauth/gateway.js";
import type { OAuthGateway } from "../core/oauth/gateway.js";
import { codeChallenge } from "../core/oauth/pkce.js";

type Account = {
  sub: string;
  email: string;
  hd?: string | null;
  name?: string | null;
  picture?: string | null;
  emailVerified?: boolean;
  grantScopes?: string[];
  omitRefreshToken?: boolean;
};

type Consent = {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scopes: string[];
  account: Account;
  /** Google issues a refresh token only when offline access was asked for. */
  offline: boolean;
  used: boolean;
};

type GatewayMethod =
  "exchangeCode" | "verifyIdToken" | "refreshAccessToken" | "revokeToken";

const USERINFO_EMAIL = "https://www.googleapis.com/auth/userinfo.email";
const ACCESS_TTL_MS = 3_600_000;
const IDENTITY_SCOPES = new Set(["openid", "email", "profile"]);

/** In-process stand-in for Google's OAuth endpoints, implementing OAuthGateway. */
export class FakeGoogleOAuth implements OAuthGateway {
  readonly revoked: string[] = [];
  readonly calls: { method: string }[] = [];

  private readonly now: () => Date;
  private n = 0;
  private revokeFails = false;
  private readonly codes = new Map<string, Consent>();
  private readonly idTokens = new Map<
    string,
    { clientId: string; account: Account }
  >();
  private readonly refreshTokens = new Map<string, string>(); // token -> clientId
  private readonly failing = new Set<string>();
  private readonly stalled = new Set<GatewayMethod>();

  constructor(opts: { now?: () => Date } = {}) {
    this.now = opts.now ?? (() => new Date());
  }

  consent(authUrl: string, account: Account): { code: string; state: string } {
    const parsed = new URL(authUrl);
    if (parsed.origin + parsed.pathname !== AUTH_ENDPOINT)
      throw new Error(`Auth URL must target the endpoint ${AUTH_ENDPOINT}`);
    const q = parsed.searchParams;
    const requested = (q.get("scope") ?? "").split(" ").filter(Boolean);
    // A sign-in asks for identity only and wants no refresh token.
    const signIn = requested.every((s) => IDENTITY_SCOPES.has(s));
    for (const [k, v] of [
      ["response_type", "code"],
      ["code_challenge_method", "S256"],
      ...(signIn ? [] : ([["access_type", "offline"]] as const)),
    ] as const) {
      if (q.get(k) !== v)
        throw new Error(`Auth URL must include ${k}=${v} (got ${q.get(k)})`);
    }
    const scopes =
      account.grantScopes ??
      requested.map((s) => (s === "email" ? USERINFO_EMAIL : s));
    const code = `fake-code-${++this.n}`;
    this.codes.set(code, {
      clientId: q.get("client_id") ?? "",
      redirectUri: q.get("redirect_uri") ?? "",
      challenge: q.get("code_challenge") ?? "",
      scopes,
      account,
      offline: q.get("access_type") === "offline",
      used: false,
    });
    return { code, state: q.get("state") ?? "" };
  }

  async exchangeCode(p: {
    clientId: string;
    clientSecret: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }) {
    await this.enter("exchangeCode");
    const c = this.codes.get(p.code);
    if (!c) throw new Error("invalid_grant: unknown code");
    if (c.used) throw new Error("invalid_grant: code already used");
    c.used = true;
    if (c.clientId !== p.clientId) throw new Error("invalid_client");
    if (c.redirectUri !== p.redirectUri)
      throw new Error("redirect_uri_mismatch");
    if (codeChallenge(p.codeVerifier) !== c.challenge)
      throw new Error("invalid_grant: PKCE verifier mismatch");

    const id = ++this.n;
    const idToken = `fake-id.${id}`;
    this.idTokens.set(idToken, { clientId: c.clientId, account: c.account });
    let refreshToken: string | null = null;
    if (c.offline && !c.account.omitRefreshToken) {
      refreshToken = `1//fake-refresh-${id}`;
      this.refreshTokens.set(refreshToken, c.clientId);
    }
    return {
      refreshToken,
      accessToken: `ya29.fake-access-${id}`,
      expiresAt: new Date(this.now().getTime() + ACCESS_TTL_MS),
      scopes: [...c.scopes],
      idToken,
    };
  }

  async verifyIdToken(p: { idToken: string; clientId: string }) {
    await this.enter("verifyIdToken");
    const t = this.idTokens.get(p.idToken);
    if (!t || t.clientId !== p.clientId) throw new Error("invalid id token");
    return {
      sub: t.account.sub,
      email: t.account.email,
      emailVerified: t.account.emailVerified ?? true,
      hd: t.account.hd ?? null,
      name: t.account.name ?? null,
      picture: t.account.picture ?? null,
    };
  }

  async refreshAccessToken(p: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  }) {
    await this.enter("refreshAccessToken");
    const owner = this.refreshTokens.get(p.refreshToken);
    if (
      owner === undefined ||
      owner !== p.clientId ||
      this.failing.has(p.refreshToken) ||
      this.revoked.includes(p.refreshToken)
    ) {
      throw new InvalidGrantError();
    }
    return {
      accessToken: `ya29.fake-access-${++this.n}`,
      expiresAt: new Date(this.now().getTime() + ACCESS_TTL_MS),
    };
  }

  async revokeToken(token: string): Promise<void> {
    await this.enter("revokeToken");
    if (this.revokeFails) throw new Error("revoke failed");
    this.revoked.push(token);
  }

  failRefresh(refreshToken: string, _error: "invalid_grant"): void {
    this.failing.add(refreshToken);
  }

  failRevoke(on: boolean): void {
    this.revokeFails = on;
  }

  /**
   * Makes `method` never answer (like a host that drops every packet) until
   * switched off, to exercise `requestTimeoutMs`. Calls are still recorded.
   */
  stall(method: GatewayMethod, on = true): void {
    if (on) this.stalled.add(method);
    else this.stalled.delete(method);
  }

  private enter(method: GatewayMethod): Promise<void> {
    this.calls.push({ method });
    return this.stalled.has(method) ? new Promise(() => {}) : Promise.resolve();
  }
}
