# @mshindi-labs/google

Multi-tenant Google API utilities for TypeScript. Each tenant brings its own Google
OAuth client; tokens are envelope-encrypted at rest; it sends email through Gmail, books
appointments on Google Calendar and reads and writes Google Sheets.

**Documentation: https://baraka-mshindi.github.io/google/**

```sh
npm i @mshindi-labs/google @googleapis/gmail nodemailer html-to-text
npm i @mshindi-labs/google @googleapis/sheets@^14   # Sheets, on Node 18 / 20
```

## Quick start

```ts
import { Pool } from "pg";
import { createGoogle, StaticKeyProvider } from "@mshindi-labs/google/core";
import { createGmail } from "@mshindi-labs/google/gmail";
import { createPostgresStore } from "@mshindi-labs/google/postgres";

const pool = new Pool(); // run getMigrations() from /postgres once
const google = createGoogle({
  store: createPostgresStore({ query: (sql, p) => pool.query(sql, p) }),
  keyProvider: new StaticKeyProvider({
    keys: { v1: Buffer.from(process.env.GOOGLE_KEK!, "base64") }, // 32 bytes
    current: "v1",
  }),
  callbackUrl: "https://app.example.com/api/google/callback",
});

// 1. The tenant admin pastes their OAuth client ID and secret.
await google.clients.configure({ tenantId, actorId, clientId, clientSecret });

// 2. Send them to Google's consent screen; handle the redirect back.
const { url } = await google.oauth.createAuthUrl({
  tenantId,
  actorId,
  services: ["gmail"],
  intendedEmail: "support@example.com",
});
const { connection } = await google.oauth.handleCallback({
  code,
  state,
  error,
});

// 3. Send mail as that mailbox.
const gmail = createGmail(google);
await gmail.send({
  tenantId,
  actorId,
  connectionId: connection.id,
  to: ["jane@customer.example"],
  subject: "Your order has shipped",
  html: "<p>Hello</p>",
});
```

Entry points: `/core`, `/gmail`, `/calendar`, `/sheets`, `/postgres`, `/testing` (there is no root import).
Optional peers (`@googleapis/gmail`, `@googleapis/calendar`, `@googleapis/sheets`, `nodemailer`, `html-to-text`, KMS clients) are
loaded on first use; a missing one throws `MissingPeerDependencyError` with the
`npm i` command to run.

Every library error extends `GoogleLibError` and carries a stable `code` (for example
`connection_revoked`). Match errors on `err.code`, not `instanceof`: if your app loads
the ESM build of one entry point and the CommonJS build of another, each build has its
own error classes and `instanceof` can be false for a genuine library error.

## Request timeouts

Every request the library makes to Google is bounded: token refresh, code exchange,
ID-token verification, revoke, and the Gmail, Calendar and Sheets API calls. One
request may take `requestTimeoutMs` (default 10 000):

```ts
const google = createGoogle({
  store,
  keyProvider,
  callbackUrl,
  requestTimeoutMs: 15_000,
});
```

When it runs out the call throws `GoogleTimeoutError` (`code: "google_timeout"`, with
`operation` and `timeoutMs`). A timeout says nothing about the grant: the connection
stays `active` and no `connection.revoked` event is emitted, so do not ask the user to
reconnect; try again later.

Two cases are reported differently because the request may already have reached
Google. A `gmail.send` that times out while the message is being sent throws
`SendOutcomeUnknownError` (`send_outcome_unknown`), and a Sheets `append` or `batch`
throws `SheetsWriteOutcomeUnknownError`; both carry the timeout as `cause`. **After a
send timeout you cannot know whether the email went out.** Do not retry it
automatically. A `google_timeout` from `gmail.send` itself always comes from the token
refresh before the send, so nothing was sent and a retry is safe.

`createServiceAccountTokenSource` takes the same `requestTimeoutMs`.

## Guides

- [Tenant setup](docs/guides/tenant-setup.md): for a tenant admin creating the Google OAuth client.
- [Host integration](docs/guides/host-integration.md): wiring, routes, error messages, key providers.
- [Sign in with Google](docs/guides/sign-in.md): let a tenant's users sign in with the tenant's own client; the secret stays in the library.
- [Calendar scheduling](docs/guides/calendar-scheduling.md): idempotent booking, reschedule, cancel, free/busy.
- [Google Sheets](docs/guides/sheets.md): read rows as objects, append without duplicates, atomic batch formatting, as a connected account or a service account.
- [Bulk sending](docs/guides/bulk-sending.md): a queue pattern that never double-sends.
- [Prisma and TypeORM](docs/guides/orm-integration.md): plugging an ORM into the Postgres store.
- [Postgres row-level security](docs/guides/postgres-rls.md): optional database-enforced tenant isolation.
- [Design spec](docs/SPEC.md): invariants, flows, threat model.

## Security model

- **Envelope encryption.** Client secrets and refresh tokens are AES-256-GCM encrypted
  with per-value keys, wrapped by a `KeyProvider` (KMS in production). The key
  encryption key never lives in the database.
- **Bound ciphertext.** Each value's tenant, record and field are authenticated data, so
  a ciphertext copied to another tenant or column fails to decrypt.
- **Hardened OAuth.** Single-use hashed `state` bound to tenant and actor, PKCE S256, a
  fixed HTTPS redirect URI, and ID token checks (audience, verified email, hosted
  domain, intended account).
- **Least privilege.** Only `openid email`, `gmail.send` and, for Calendar, `calendar.events.owned` and
  `calendar.events.freebusy`. Tokens are revoked at
  Google on a wrong-account or partial-scope consent, and when a tenant disconnects.
- **No secrets in output.** Errors, events and logs are redacted; events never carry
  bodies, tokens or secrets, and recipients can be hashed (`redactRecipients`).

## Requirements

Node 18 or newer. ESM and CommonJS are both supported. MIT licensed.
