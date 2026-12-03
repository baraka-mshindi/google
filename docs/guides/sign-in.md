# Sign in with Google

How to let a tenant's users sign in to your application with Google, using the tenant's
own OAuth client. The library exchanges the code itself, so the client secret never
reaches your code, and hands you a verified identity.

Sign-in is separate from connecting a mailbox. It asks for `openid email profile` only,
requests no offline access, and stores no connection and no token.

## 1. Set a second redirect URI

```ts
export const google = createGoogle({
  store,
  keyProvider,
  callbackUrl: "https://app.example.com/api/google/callback", // connect a mailbox
  signInCallbackUrl: "https://app.example.com/api/google/sign-in/callback",
});
```

`signInCallbackUrl` follows the same rules as `callbackUrl` (HTTPS, or http for
`localhost`, `127.0.0.1` and `[::1]`) and must differ from it. The tenant admin adds
**both** URLs under **Authorized redirect URIs** in their Google client
(see [tenant setup](./tenant-setup.md), step 4). Without `signInCallbackUrl` the two
calls below throw `invalid_config`.

## 2. Start

```ts
const { url } = await google.oauth.createSignInUrl({
  tenantId,
  intendedEmail: "amina@northwind.example", // optional
});
// redirect the browser to `url`
```

`intendedEmail` is sent to Google as `login_hint` and enforced on the way back: a
different account fails with `unexpected_account`. Pass it when the person has already
typed their address (for example to find their tenant). Leave it out to accept any
account the tenant's client allows.

If the tenant's client has a `hostedDomain`, only accounts in that Workspace domain can
sign in.

## 3. Finish

```ts
app.get("/api/google/sign-in/callback", async (req, res) => {
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  try {
    const { tenantId, identity, idToken } =
      await google.oauth.handleSignInCallback({
        code: str(req.query.code),
        state: str(req.query.state),
        error: str(req.query.error),
      });
    // identity: { sub, email, hostedDomain, name, picture }
    await startSessionFor(tenantId, identity);
    res.redirect("/");
  } catch (err) {
    const code = err instanceof GoogleLibError ? err.code : "unknown";
    res.redirect(`/sign-in?error=${code}`);
  }
});
```

What the library has checked before it returns:

- the `state` is one it issued for sign-in, unused and under 10 minutes old (it is
  consumed even when the call fails);
- the code was exchanged with PKCE and the tenant's client;
- the ID token is signed by Google for that client;
- the email is verified, and matches `hostedDomain` and `intendedEmail` when set.

`identity.email` is trimmed and lower-cased. `identity.sub` is Google's stable id for the
account: key your own user records on `(tenantId, sub)`, not on the email, which a
Workspace admin can change.

**Deciding who may sign in is your job.** The library proves which Google account this
is. Whether that account maps to a user of yours, and whether that user is active, is
application policy.

`idToken` is the raw Google ID token, for hosts whose auth framework wants to verify it
again. Treat it like a credential: do not log it, and do not put it in a URL.

## 4. Errors

| `code`                        | Suggested message                                             |
| ----------------------------- | ------------------------------------------------------------- |
| `oauth_client_not_configured` | "Google sign-in is not set up for your organization."         |
| `invalid_oauth_state`         | "This sign-in link expired or was already used. Start again." |
| `oauth_consent_denied`        | "Google sign-in was cancelled."                               |
| `unexpected_account`          | "That Google account cannot be used here."                    |
| `google_api`                  | "Google returned an error. Try again later."                  |

## 5. Things to know

- A state from `createSignInUrl` is refused by `handleCallback`, and a connect state is
  refused by `handleSignInCallback`.
- Nothing is revoked at Google after a sign-in. Revoking the short-lived access token
  would revoke the person's whole grant to the client, and with it any mailbox they
  connected.
- Each successful sign-in emits `sign_in.completed` (`tenantId`, `googleSub`, `email`).
- Pending states are cleaned up by the same `purgeExpiredStates` job.

## 6. Testing

`FakeGoogleOAuth` from `/testing` understands sign-in URLs. Accounts may carry `name`
and `picture`:

```ts
const { url } = await google.oauth.createSignInUrl({ tenantId });
const { code, state } = fake.consent(url, {
  sub: "s1",
  email: "amina@northwind.example",
  name: "Amina Otieno",
});
const { identity } = await google.oauth.handleSignInCallback({ code, state });
```
