# Login method takeover and recovery, email addresses, and transactional email

Status: agreed design, not implemented yet. Each step in the [work plan](#work-plan) is one ticket and one pull request.

## The problem

A user can have several login methods (Google, GitHub, atproto…). Today, someone who gets control of any one of them can take over the user for good:

1. They log in with the stolen method. The provider vouches for them, so to us they are the user.
2. They link a login method of their own.
3. They remove every other method. The server refuses only to delete the _last_ one (`UserDO.deleteCredential`). The "can't remove the method you're logged in with" rule exists only in the page, and a direct `DELETE /users/api/me/credentials` skips it.
4. The real user is locked out. Recovering the stolen method at the provider doesn't help, because it is no longer linked. The attacker's sessions stay valid: removing a credential ends no sessions, the user has no way to see or end sessions, and logout ends only the session it runs in.

While they hold the user, they act as the user in every account the user belongs to, including admin actions (members, roles, invitations). They can't change plans or billing.

What already holds: no login is merged into an existing user by matching email (only a link flow adds a credential), and linking needs a live session.

Email addresses have a related weakness: the stored `verified_email` flag is whatever the provider said, for any provider, including ones whose "verified" means little.

## What we can and can't decide

If an attacker holds one of the user's login methods, then to us they _are_ that method. No rule inside the app can tell the two holders apart. Only the provider can settle that, when the user takes the account back there (new password, end the provider's sessions).

So the app doesn't try to decide who owns a stolen method. It:

- limits what any single method can do to the others,
- makes the attacker's _new_ methods easy to remove,
- ties sessions to the method they came from, so the attacker is out once the user has taken the method back at the provider and ended its sessions here,
- tells the user, by email and on the page, whenever login methods or email addresses change, and says how to reach support.

A rule where the owner of a targeted method can cancel its removal doesn't work: the attacker cancels the user's removal of the stolen method the same way. Removals here can't be cancelled by anyone but the person who asked for them. The only response to a removal is a counter-removal, which freezes everything (see below).

## Login method rules

### Terms

- **Login method:** a linked credential, identified by provider _and_ subject id. Today the page and the entitlement lookup match on provider only, which is wrong when two credentials share a provider. Everything below uses both.
- **Session's method:** the login method a session was created with. Recorded at login in the session row.
- **New method:** a method linked less than `loginMethods.newMethodPeriod` ago (default 7 days). After that it is **established**. Methods that exist when this ships count as established (we can't know their age).
- **Recent login:** a session created within `loginMethods.recentLoginWindow` (default 15 minutes).

### Removing a login method

The session's method is R, the method being removed is T.

| Situation                                                      | Result                                                                                   |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| T is the last method                                           | Refused (as today).                                                                      |
| T is new and was linked after R                                | Removed at once.                                                                         |
| T is established, or was linked before R, and R is established | **Pending removal**: takes effect after `newMethodPeriod`. Nobody but R can withdraw it. |
| R is new and T is not newer than R                             | Refused: a new method can't remove older ones.                                           |
| T has a pending removal requested by another method            | Refused (already pending).                                                               |
| T has started a pending removal of R                           | **Freeze** (below).                                                                      |

Removing needs a recent login. Removing your own session's method is allowed under the same rules. It ends your current session, so the page warns about that first. The page-only "current method" lock goes away.

When a removal takes effect, every session created with T ends at once.

### Freeze

Two methods trying to remove each other means two people hold this user. The user's login methods freeze:

- every pending removal is cancelled,
- nobody can link or remove a method,
- logging in, using the app, managing sessions and managing email addresses keep working,
- every method sees a banner explaining the freeze and what to do: take the stolen method back at its provider, then contact support (from the `support` setting).

Only a system admin lifts a freeze, through the admin API and admin page (`POST /users/admin/api/users/:id/login-methods/unfreeze`, optionally removing named methods). This is the support path: rare, but the only fair answer when the app can't tell who is who. When `email.adminAddress` is set, freezes are also emailed there.

### Linking a login method

- Linking needs a recent login. Otherwise the page asks the user to log in again first. This stops someone who stole only a session cookie, not a provider account, from changing login methods.
- A linked method records when it was linked and from which method.
- Linking sends a notification.

### Sessions

- The profile page lists the user's sessions: the method each came from, when it started, when it was last used, a short browser and OS label, and the country (from Cloudflare's `request.cf.country`). Each session can be ended, and there are "Log out other sessions" and "Log out everywhere" buttons.
- An attacker can use these to log the real user out. That is a nuisance, not a lockout: the user logs back in.
- System admins can end all sessions of any user, from the admin page and `POST /users/admin/api/users/:id/sessions/end-all` (through `handleAdmin`). The user is notified.
- An impersonation session belongs to the admin, not the user, so it is not listed and can't be ended from the user's page.

### Entitlements

Entitlements (Patreon tiers) come from every linked method that supports them, not only from the session's method. A user who logged in with Google but linked Patreon gets their tiers. This is separate from the takeover work but changes the same code, so it is in the same plan.

## Email addresses

A user has any number of email addresses. Each is **pending** or **verified**. Only verified addresses are used for anything: display, notifications, `/users/api/me`.

### Where addresses come from

| Source                             | Starts as                                                                                                   |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| A login provider, at login or link | Verified if the provider's trust rule passes (below), pending otherwise.                                    |
| The user, on the profile page      | Pending. Needs a recent login. Adding one notifies the other verified addresses.                            |
| A system admin                     | Always pending. An admin (or a stolen admin session) can't point a user's notifications at another mailbox. |

A pending address gets a verification email. Nothing else is ever sent to it.

### Trusting a provider's "verified"

Per provider: `providers.<name>.trustVerifiedEmail`. The app creator decides which providers they trust. The defaults:

- **Google: trusted only for the cases Google says are safe** ([Verify the Google ID token](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)):
  - Gmail accounts: the address ends in `@gmail.com` or `@googlemail.com`.
  - Google Workspace accounts: `email_verified` is true and the `hd` (hosted domain) claim is present.
  - Anything else Google returns (a non-Gmail address on a consumer account) is pending.
- **Every other provider: not trusted.** That includes Patreon and Twitch.
- **atproto: never trusted, and the setting is refused for it.** Anyone can run a PDS.
- A new provider is untrusted by default unless it has signals as strong as Google's, and its trust rule says exactly which.

`trustVerifiedEmail: false` turns trust off for Google too. `true` on another provider trusts its own `verified` flag.

### Verification link

- A single-use token, 24 hours, stored hashed and looked up by its hash only. Sending a new link to the same address replaces the old one.
- The link opens a page. GET never changes state: the page has a "Verify" button that POSTs.
- **By default the click must come from a session of the user who added the address** (`email.verification.requireLogin`, default `true`). If the browser isn't logged in as that user, the page asks them to log in with any of their methods and then shows the button. So the owner of a mistyped address, or a victim tricked into clicking for an attacker's user, can't verify it.
- With `requireLogin: false` the token alone verifies. The page then names the site and offers "This wasn't me", which cancels the pending address.
- Verifying an address creates a notice to the user's other verified addresses.

### Several addresses

- **Primary:** the user marks one verified address primary. By default it is the first verified one. It is what the pages, the admin lists and `/users/api/me` show. Security notifications go to every verified address, not only the primary.
- **Duplicates allowed:** the same verified address may belong to several users (a person's work and personal users, say). A future email login has to let the person pick which user to log into, which is out of scope here.
- **Removing an address:** any time, without a waiting period. The removed address gets a final notice: "If this wasn't you, log in to manage your addresses, or contact support", with the support contact from the `support` setting. A waiting period wouldn't help here: the attacker could cancel the removal of their own address the same way the user cancels theirs. The user can't remove their last verified address while a login method's removal is pending, so a pending removal is always announced somewhere.

## Notifications

| Event                                | Email                                                | Banner on next login with each other method |
| ------------------------------------ | ---------------------------------------------------- | ------------------------------------------- |
| Login method linked                  | yes                                                  | yes                                         |
| Login method removal requested       | yes                                                  | yes, until it takes effect or is withdrawn  |
| Removal withdrawn                    | yes                                                  | yes                                         |
| Login method removed                 | yes                                                  | yes                                         |
| Login methods frozen or unfrozen     | yes (and `email.adminAddress`)                       | yes, while frozen                           |
| "Log out everywhere" (user or admin) | yes                                                  | no                                          |
| Email address added or verified      | yes, to the other addresses                          | no                                          |
| Email address removed                | yes, final notice to that address, and to the others | no                                          |

Recipients: every verified address of the user, de-duplicated. The stolen method is often the user's mailbox too (a Google account is Gmail), so mailing only one address would tell the attacker and nobody else.

The banner works with no email configured, and the rules apply either way. Without email, the startup log says once that changes are announced only on the page, and email verification is off: provider addresses that pass the trust rule are verified, every other address stays pending.

Notifications are rate-limited per user (at most one email per event type per 10 minutes, the rest folded into the next one), so an attacker can't flood the inbox by linking and unlinking.

### Email content rules

- Fixed templates in the source. The only values in them are the provider label, the method's identifier (handle or email), the address, times, the site name and the support contact.
- HTML part built with `safeHtml`. Text part with CR and LF stripped from every value. Subject is a constant per event, with no values in it.
- Links go only to fixed pages (`${origin}${usersPath}profile`) and the verification page. The verification token is the only token in any link.
- Never log addresses or bodies. Log the event, the user id and the transport's message id.
- One recipient per message. Never put two users' addresses in one message.

## Configuration added

```ts
createStartupAPI({
  email: {
    from: { email: 'no-reply@example.com', name: 'Example' },
    replyTo: { email: 'support@example.com', name: 'Example support' }, // optional
    transport: cloudflareEmail({ binding: 'EMAIL' }),
    adminAddress: 'ops@example.com', // optional: freeze alerts
    verification: { requireLogin: true }, // default
  },
  support: { email: 'support@example.com', url: 'https://example.com/help' }, // either or both, optional
  loginMethods: {
    newMethodPeriod: { days: 7 }, // default
    recentLoginWindow: { minutes: 15 }, // default
  },
  providers: {
    google: { trustVerifiedEmail: true }, // default: Gmail and Workspace rules above
    patreon: { trustVerifiedEmail: false }, // default for every provider but Google
  },
});
```

## Email transport layer

StartupAPI sends email through a transport the app passes in its config. The core never knows which service is used.

Workers are bundled ahead of time, so config can't name a package as a string to load at runtime. The app imports the module and passes it in:

```ts
import { cloudflareEmail } from '@startup-api/email-cloudflare';
// or: import { amazonSesEmail } from '@startup-api/email-amazon-ses';
```

`email` is optional. Without it, no email is sent (see the fallback above).

### Interface (in the core package)

Exported from the subpath `@startup-api/cloudflare/email`. The modules list `@startup-api/cloudflare` as a peer dependency and import types only.

```ts
export interface EmailAddress {
  email: string;
  name?: string;
}

export interface OutgoingEmail {
  from: EmailAddress;
  to: EmailAddress; // exactly one recipient
  replyTo?: EmailAddress;
  subject: string;
  text: string;
  html: string;
  /** Short labels for the provider's own reporting, e.g. { event: 'method_linked' }. Not shown to the recipient. */
  tags?: Record<string, string>;
}

export type EmailSendResult =
  | { ok: true; messageId?: string }
  | {
      ok: false;
      /** True when the same message may succeed later (rate limit, outage). */
      retryable: boolean;
      reason: 'rejected' | 'suppressed' | 'rate_limited' | 'misconfigured' | 'unavailable';
      /** The provider's own error code, for logs. Must not contain addresses or message content. */
      providerCode?: string;
    };

export interface EmailTransport {
  /** For logs and the admin page, e.g. 'cloudflare' or 'amazon-ses'. */
  readonly name: string;
  /** Bindings and secrets come from env on each call, never from module state. */
  send(message: OutgoingEmail, env: unknown): Promise<EmailSendResult>;
}
```

- A transport never throws for a delivery problem. It returns `ok: false`. It throws only for a programming error (a malformed message).
- The core validates `from` and `to` before calling the transport, and builds `subject`, `text` and `html` itself. A transport only maps fields.
- The core sends from `ctx.waitUntil()` (or the DO's own context), so a slow provider doesn't hold up the response. It retries a `retryable` failure once. A durable queue (Cloudflare Queues) is a later step if one retry proves too little.
- The core ships an in-memory test transport (`@startup-api/cloudflare/email/testing`) that records messages, used by our tests and available to apps.
- The core also ships a conformance test suite each module runs against its own transport, with the provider's API mocked: field mapping, one recipient, the error-to-result mapping, and no secrets or addresses in returned results.

### Module repositories

Each in its own repository in the StartupAPI org, published as its own npm package:

| Repository                                | Package                         | Sends with                       |
| ----------------------------------------- | ------------------------------- | -------------------------------- |
| `StartupAPI/startup-api-email-cloudflare` | `@startup-api/email-cloudflare` | Cloudflare Email Service binding |
| `StartupAPI/startup-api-email-amazon-ses` | `@startup-api/email-amazon-ses` | Amazon SES v2 API                |

#### Cloudflare Email Service (`@startup-api/email-cloudflare`)

- Uses the `send_email` binding: `"send_email": [{ "name": "EMAIL", "allowed_sender_addresses": ["no-reply@example.com"] }]`. The README recommends `allowed_sender_addresses` so a bug can't send as another address.
- Calls `env.EMAIL.send({ from, to, replyTo, subject, html, text })` and returns `{ ok: true, messageId }`.
- Sending to any recipient needs a Workers Paid plan. On the Free plan only verified destination addresses work, which the README states.
- Error mapping, from the binding's `code`:
  - `rate_limited`, retryable: `E_RATE_LIMIT_EXCEEDED`, `E_DAILY_LIMIT_EXCEEDED`.
  - `unavailable`, retryable: `E_EMAIL_SENDING_NOT_READY`, `E_INTERNAL_SERVER_ERROR`, `E_DELIVERY_FAILED`.
  - `suppressed`: `E_RECIPIENT_SUPPRESSED`.
  - `misconfigured`: `E_SENDER_*`, `E_RECIPIENT_NOT_ALLOWED`, `E_RECIPIENT_PLAN_RESTRICTED`, `E_ACCOUNT_SUSPENDED`.
  - `rejected`: the rest.
- Local `wrangler dev` simulates the binding: messages are logged and saved locally, not delivered. `remote: true` on the binding sends real mail. The README says so.
- The domain must be onboarded to Email Sending (`wrangler email sending enable example.com`). Deploy doesn't check this, so the first send fails with `misconfigured`, and the log says why.

#### Amazon SES (`@startup-api/email-amazon-ses`)

- SES v2 `SendEmail`: `POST /v2/email/outbound-emails` on the regional SES endpoint, signed with SigV4 by `aws4fetch` (works in Workers on `fetch` and WebCrypto). Its built-in retries are turned off (`retries: 0`); the core does the retrying. To confirm while building: the regional host (`email.{region}.amazonaws.com`) and the signing service name, which the API page doesn't state.
- Body: `FromEmailAddress`, `Destination.ToAddresses`, `ReplyToAddresses`, `Content.Simple` with `Subject`, `Body.Html` and `Body.Text` (UTF-8), optional `ConfigurationSetName`, and `tags` as `EmailTags`.
- Config: `amazonSesEmail({ region, configurationSet?, accessKeyIdEnv = 'AWS_SES_ACCESS_KEY_ID', secretAccessKeyEnv = 'AWS_SES_SECRET_ACCESS_KEY' })`. The keys are Worker secrets. The README gives a least-privilege IAM policy: `ses:SendEmail` on the sending identity only.
- Error mapping, from the response:
  - `rate_limited`, retryable: `TooManyRequestsException`, HTTP 429.
  - `unavailable`, retryable: HTTP 5xx, network errors.
  - `misconfigured`: `AccountSuspendedException`, `SendingPausedException`, `MailFromDomainNotVerifiedException`, `NotFoundException`, 403.
  - `rejected`: `MessageRejected`, `BadRequestException`, `LimitExceededException`.
- Bounce and complaint handling (SNS) is out of scope for the first version. The README says to use a configuration set with suppression on.

## Data changes

`UserDO`:

- `sessions.meta` records the session's method: `provider` and `subject_id` (today only `provider`).
- `sessions` gains `last_used_at` (updated at most once per renewal, like `expires_at`), `client_label` (short browser and OS) and `country`.
- `user_credentials` gains `linked_at`, `linked_by_provider`, `linked_by_subject_id`.
- New `emails` (`address`, `status` pending or verified, `source` provider, user or admin, `source_provider`, `added_at`, `verified_at`, `is_primary`). The `profile.email` and `profile.verified_email` columns become the primary verified address, kept in step, until they can be dropped.
- New `email_verifications` (`token_hash`, `address`, `expires_at`).
- New `pending_removals` (`provider`, `subject_id`, `requested_by_provider`, `requested_by_subject_id`, `requested_at`, `effective_at`). A DO alarm applies removals when they fall due.
- New `login_method_state` single row: `frozen_at`, `frozen_reason`.
- New `notices` (event, created_at, seen-by list), which feeds the banners and the email rate limit.

`deleteCredential` takes the session's method and applies the rules in the DO, so the page and the API can't disagree. `SystemDO`'s user list shows the primary verified address.

## Upgrade notes (for CHANGELOG.md, per release)

- **Sessions tied to login methods: everyone is logged out once.** Sessions created before that release don't record the method they came from, so removing a login method couldn't end them. Under the pre-1.0 security-fix rule we end them rather than keep that gap open. Logging in again restores everything.
- **Email addresses are checked again by the new trust rules.** An address stays verified only if it passes them (for Google, Gmail or Workspace). Every other address becomes pending, and the user gets a verification link at their next login (or, with no email configured, it stays pending). If the stored provider data doesn't show Google's `hd` claim, a Workspace address becomes pending until the user's next Google login checks it. Nothing is deleted.
- Login methods that exist at upgrade count as established.
- Nothing users can't recreate is lost: accounts, memberships and billing are untouched.

## Work plan

Each step is one ticket and one pull request. Steps 1 to 3 can run alongside step 4.

1. **Core email layer.** `email` and `support` config, `EmailTransport` interface, test transport, conformance suite, send with one retry. No emails sent yet.
2. **Cloudflare Email Service module** (`StartupAPI/startup-api-email-cloudflare`).
3. **Amazon SES module** (`StartupAPI/startup-api-email-amazon-ses`).
4. **Sessions tied to login methods** (security fix, logs everyone out). Record provider and subject in sessions, sessions list with browser and country, "log out other sessions / everywhere", admin "end all sessions", removing a method ends its sessions, drop the page-only "current method" lock, match methods by provider and subject.
5. **Recent-login requirement** for linking and removing login methods (and, from step 6, adding email addresses).
6. **Several email addresses with verification.** Per-provider trust rules, pending addresses, verification link (login required by default), primary address, admin-added addresses pending, self-service add and remove, final notice on removal, upgrade re-check.
7. **Seniority, pending removals and freeze.** Link metadata, removal rules in `UserDO`, alarm, freeze, admin unfreeze, `email.adminAddress` alert, banners.
8. **Notifications.** Templates, every verified address, rate limit, banners without email.
9. **Entitlements from every linked method.**
10. **Later:** Google Cross-Account Protection (RISC). End a Google method's sessions when Google reports the account hijacked or its sessions revoked.

Every step adds tests that try the attack, per AGENTS.md. For example: a new method removing an older one, a stolen established method removing another, mutual removal freezing, a removed method's session failing, a stale session linking a method, a verification link clicked from another user's session or from no session, a non-Gmail Google address arriving as verified, an admin-added address, an email body with `<img src=x onerror=alert(1)>` in a handle, CR and LF in a value.

## Sources

- [OWASP Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html): re-authentication for sensitive actions, ending sessions on recovery.
- [Ory: secure account linking](https://www.ory.sh/blog/secure-account-linking-iam-sso-oidc-saml): linking needs prior authentication and re-authentication.
- [NIST SP 800-63B](https://pages.nist.gov/800-63-4/sp800-63b.html?locale=en) and its [authenticator lifecycle notes](https://pages.nist.gov/800-63-3-Implementation-Resources/63B/Lifecycle): notify the subscriber when an authenticator is bound.
- [Google: verify the Google ID token](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token): when Google's email claim can be trusted.
- [OpenID RISC profile](https://openid.net/specs/openid-risc-1_0-final.html): account and session events from identity providers.
- [WorkOS: session revocation](https://workos.com/blog/session-revocation-sign-out-everywhere): sign-out-everywhere.
- [Cloudflare Email Service Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/), [send bindings](https://developers.cloudflare.com/email-service/configuration/send-bindings/), [local development](https://developers.cloudflare.com/email-service/local-development/sending/).
- [Amazon SES v2 SendEmail](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html), [aws4fetch](https://github.com/mhart/aws4fetch).
