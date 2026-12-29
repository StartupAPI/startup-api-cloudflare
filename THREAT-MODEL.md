# Threat model: Startup API for Cloudflare

<!-- threat-model-format: 1 -->

## System

`@startup-api/cloudflare` is an npm package. Apps call `createStartupAPI()` to get a Cloudflare Worker that sits in front of their own origin. It serves login, sessions, accounts, memberships, invitations, feature flags, entitlements and an admin dashboard under `USERS_PATH` (default `/users/`), from the app's own origin. It proxies every other request to the origin, enforcing the app's access policy and sending identity in `X-StartupAPI-*` headers. State lives in Durable Objects (UserDO, AccountDO, CredentialDO, SystemDO) and R2. Tests, `scripts/`, `specs/` and `test/` do not ship.

Deployment facts: the worker is internet-facing. The origin is any server the app owner runs, behind the worker; it trusts the `X-StartupAPI-*` headers. Sibling subdomains of the app's registrable domain may be run by other parties (assumed).

## Principals

- P1 Anonymous visitor: anyone on the internet. Controls: every part of the request (path, query, headers, cookies, body). Trusted for: nothing.
- P2 Login provider or atproto server: Google, Twitch, Patreon, or a PDS / authorization server discovered from a handle the visitor typed, which the visitor may run. Controls: every response body, redirect and claim it returns. Trusted for: only the identity it can prove (atproto: the `sub` must resolve to an identity whose authorization server is the issuer).
- P3 Sibling subdomain: a page on another host under the same registrable domain. Controls: same-site requests, cookies it can set for the parent domain, frames. Trusted for: nothing.
- P4 Logged-in user: controls their own profile and their login methods, and acts on accounts only through their role in each.
- P5 Account admin: role 1 in an account. Trusted for: that account's name, avatar, members (except adding people directly) and invitations. Not trusted for: plan, billing state, other accounts.
- P6 System admin: a user listed in `ADMIN_IDS`. Trusted for: everything in the admin dashboard, including impersonation.
- P7 Origin: the app's own server. Trusted for: its own pages. Not trusted for: framework routes.
- P8 Repository collaborator: can push branches and open pull requests. Trusted for: changes that pass review on `main`.
- P9 Party between the worker and the origin: someone on the network path, or a server that answers for the origin's hostname. Controls: what it can read or change in transit. Trusted for: nothing.

## Assets

- A1 Sessions and login methods: logging in as someone else, or keeping access after logout or removal.
- A2 Identity at the origin: the origin acting for a forged user, account, entitlement or feature.
- A3 Account control: membership, roles, invitations, plan and billing state.
- A4 Stored secrets: provider tokens, DPoP keys, session ids (stored hashed), invitation tokens (stored hashed).
- A5 Gated origin content: pages the access policy reserves for logged-in, entitled or feature-flagged visitors.
- A6 The npm package: a release published from code that did not pass review.

## Wanted

- W1 A visitor logs in, or stays logged in, as an identity no provider proved for them (A1). Where: S2.
- W2 The origin receives a forged or stale identity, account, entitlement or feature (A2). Where: S1, S3.
- W3 A user acts on an account beyond their current role, or changes plan or billing (A3). Where: S3, S4.
- W4 A visitor gets gated origin content through a request path that the policy reads as another page (A5). Where: S1. Within the stance of N1.
- W5 State changes from another site: CSRF, a login started cross-site, clickjacking a framework page. Where: S2, S3, S4.
- W6 Script injection in a framework page from user-, account- or provider-controlled values. Where: S3, S4.
- W7 A secret is stored unhashed or unencrypted, logged, or returned (A4). Where: S5.
- W8 A release published from unreviewed code (A6). Where: S7.

## Not wanted

- N1 New request-path spellings for the access policy, beyond its stated baseline, unless the spelling is well known to be exploitable against a common origin server or framework. The baseline: the path is decoded once (RFC 3986 normalization); forms servers read differently are refused (`readPath`, following Spring Security's `StrictHttpFirewall`, plus encoded delimiters, trailing dots and spaces, case- and normalization-ambiguous Unicode, IIS stream and 8.3 names, script path info); and the aliases in `canonicalPath`, which only add requirements. A route only one origin's own configuration creates (a custom rewrite) is the app owner's to protect. Reason: the space of origin quirks is open-ended; the README tells owners to use a strict default, gate by prefix, and check identity at the origin. Source: owner decision, PR #214.
- N2 User avatars served to anyone who knows the user id (`/users/api/users/<id>/avatar`). Reason: intended; avatars are public, like a profile picture. Account avatars stay members-only. Source: README "User avatars are public", PR #208.
- N3 `csrf.trusted_origins` not applying to framework routes under `USERS_PATH`. Reason: intended; trusted origins may act as the visitor against the origin, never against accounts, login methods or the admin API. Source: owner decision; `src/createStartupAPI.ts` comment at the CSRF check.

## Validation

- V1 A finding names the request (method, path, headers, body), the principal that sends it, and the handler path from the route to the operation, with file and line.
- V2 A finding that depends on origin behaviour names the server or framework that behaves that way, and is weighed against N1.
- V3 A fix comes with an attack test that fails without it (`npm test`; browser tests with `npx playwright test test/browser/ --project=chromium`).

## Surfaces

### S1 Proxy and access policy

- paths: `src/createStartupAPI.ts`, `src/policy/**`, `src/features/**`, `src/PowerStrip.ts`
- reached by: P1, P3, P4, P9
- input: the request path, headers and cookies of every request that isn't a framework route
- invariants:
  - I1 Every client header an origin could read as `X-StartupAPI-*`, or as a path, method or host override, is removed before forwarding. Enforced: `src/createStartupAPI.ts` `stripStartupAPIHeaders`, `isStartupAPIHeaderName`, `isRequestOverrideHeaderName`.
  - I2 A path that some server reads differently is refused before any rule is matched. Enforced: `src/policy/accessPolicy.ts` `readPath`, `unmatchablePattern`.
  - I3 A request satisfies the rule for its spelling and the rule for its alias. Enforced: `AccessPolicy.evaluateAll`; `src/createStartupAPI.ts` (every rule must allow).
  - I4 `X-StartupAPI-Account-Id` and account features come from a membership the account confirms. Enforced: `src/accounts/membership.ts` `verifiedCurrentAccount`.
  - I23 Requests travel to the origin over `https:` only (plain `http:` to this machine alone, or through a service binding). Enforced: `isAllowedOriginUrl` and `fetchOrigin` in `src/externalFetch.ts`, `src/configCheck.ts`; `test/origin_https.spec.ts`. Not covered, by decision: all origins behind one worker share `ORIGIN_SECRET` (#223), and `https:` proves the hostname, not who owns it (#225).
  - I20 A Patreon entitlement requirement counts only memberships of the app's own campaign: a policy that has one cannot be created without `providers.patreon.campaignId`. Enforced: `requirePatreonCampaign` in `src/createStartupAPI.ts`; `test/patreon_campaign.spec.ts`.
- sinks: `originFetch`, the identity headers

### S2 Login, sessions and login methods

- paths: `src/auth/**`, `src/handlers/auth.ts`, `src/handlers/utils.ts`, `src/handlers/logoutPage.ts`, `src/cookies.ts`, `src/CookieManager.ts`, `src/crypto/**`, `src/loopbackCookies.ts`
- reached by: P1, P2, P3, P4
- input: start POSTs, provider callbacks, provider and PDS responses, cookies
- invariants:
  - I5 A flow starts only with a POST from our pages, binds `state` to the browser and the session it started in, and uses PKCE/PAR/DPoP where the provider supports them. Enforced: `src/auth/flowCookie.ts`, `finishLogin` in `src/auth/index.ts`.
  - I6 A credential is written only if it still belongs to the user read at the start, and the new session is ended if it was removed meanwhile. Enforced: `CredentialDO.putIfOwner`, `finishLogin`.
  - I21 A user always keeps one login method: the count check and the removal are one step in the UserDO, with no await between them. Enforced: `UserDO.deleteCredential`; `test/write_races.spec.ts`.
  - I7 Session cookies use the `__Host-` prefix, and a cookie name sent twice counts as absent. Enforced: `src/handlers/utils.ts` `SESSION_COOKIE`, `src/cookies.ts` `parseCookies`.
  - I8 An impersonation session holds only while the admin's own session is live and the admin is in `ADMIN_IDS`, and never grants admin. Enforced: `derivedSessionHolds`, `isAdmin`.
  - I18 The worker's own cookies (session, impersonation backup, login flow) never reach the origin. Enforced: `withoutOwnCookies` in `src/cookies.ts`, called from `stripStartupAPIHeaders`; `test/session_hygiene.spec.ts`.
  - I19 A login ends the sessions the browser's cookies held before it, and a logout that could not end a session on the server says so instead of redirecting. Enforced: `endSessions` in `src/handlers/utils.ts`, `finishLogin`, `handleLogout`.
  - I26 Nothing a login server or PDS says is taken as proof beyond the account's DID: an atproto email is stored unverified, a handle only when the DID document and the handle agree, and a handle or DID is checked for its form before a request is built from it. Enforced: `resolveIdentity`, `normalizeHandle`, `isValidDid` in `src/auth/atproto/identity.ts`; `test/atproto.spec.ts`, `test/login_hardening.spec.ts`.
  - I27 A callback is acted on, and its `error` shown, only after `state` matched the flow cookie; Google and Twitch codes are redeemed with the PKCE verifier from that cookie. Enforced: `OAuthProvider.exchange`, `AtprotoProvider.exchange`; `test/login_hardening.spec.ts`.
  - I34 With `registrationClosed`, a login creates no user: an identity that belongs to nobody (or only to a deleted user) is refused before anything is written for it. Linking to the logged-in user is not sign-up and still works. Enforced: `finishLogin` (`RegistrationClosedError`); `test/registration_closed.spec.ts`.
- sinks: `UserDO.createSession`, `CredentialDO` writes

### S3 User and account API, invitations and pages

- paths: `src/handlers/**`, `src/accounts/**`, `src/images/**`, `src/schemas/**`, `public/users/**`, `src/frameProtection.ts`, `src/safeHtml.ts`
- reached by: P3, P4, P5
- input: JSON bodies, path ids, uploaded images
- invariants:
  - I9 Who belongs to an account, and with which role, is asked of the AccountDO, never read from the UserDO copy. Enforced: `src/accounts/membership.ts`; lint `MEMBERSHIP_FROM_ACCOUNT` in `eslint.config.mjs`.
  - I10 Every state-changing request under `USERS_PATH` passes the cross-origin check, and no response there can be framed. Enforced: `src/handlers/csrf.ts` `rejectCrossOrigin`, `withFrameProtection`.
  - I11 Markup is built only with `safeHtml`. Enforced: `src/safeHtml.ts`; lint rules in `eslint.config.mjs`.
  - I12 Request bodies are validated with strict schemas for that caller, and read with a size cap. Enforced: `src/schemas/**`, `src/limitedBody.ts`.
  - I25 Who belongs to an account is shown only to that account's admins and to system admins. Any other member gets the admins' names and nothing more: the server leaves the rest out of the response instead of hiding it in the page. Enforced: `seesMembers` in `src/handlers/ssr.ts`, `AccountDO.getAdminNames`; `test/account_page_members.spec.ts`. The same holds for the account's billing status (status, next billing date, next plan): such a member gets the plan and nothing else, in the pages and in `/api/me`. Enforced: `billingVisibleTo` in `src/billing/visibility.ts`.
  - I28 An avatar's declared size is read from its header and capped before the file is stored, resized or served, with or without the Images binding; a file stored unchanged must have a readable size within the smaller limit. Enforced: `readImageDimensions` (`src/images/dimensions.ts`), `processAvatar`; `test/avatar_dimensions.spec.ts`.
  - I29 An account has at most one open invitation per open spot (its plan's `max_members` less its members), never more than its invitation log holds (`invitations.log_size`, 200 unless configured, at most 1000), and the log is bounded. The count and the insert are one step in the AccountDO. Enforced: `AccountDO.createInvitation`, `openInvitationLimit`, `pruneInvitationLog`; `test/invitation_limits.spec.ts`.
- sinks: AccountDO and UserDO writes, R2 image writes

### S4 Admin dashboard

- paths: `src/handlers/admin.ts`, `src/handlers/adminPages.ts`, `public/users/admin/**`
- reached by: P6, and P1–P5 trying to
- input: admin page addresses (the id segment, the search text), admin API requests
- invariants:
  - I13 Every admin route goes through `handleAdmin` and `isAdmin`. Enforced: `src/handlers/admin.ts`.
  - I33 The admin API acts only on a user or account that exists: every id, in the path or the body, is checked to be an id and looked up in the index before a Durable Object is touched (`test/admin_pages.spec.ts`). An admin page shows and acts on exactly the user or account its address names. The server checks the id, renders the page from it, and writes each change's API path into the page; no script reads the address. The pages run no inline script (`script-src 'self'`). Enforced: `renderAdminPage`, `ENTITY_ID` in `src/handlers/admin.ts`, `ADMIN_PAGE_CSP` in `src/handlers/adminPages.ts`; `test/admin_pages.spec.ts`, `test/browser/admin-pages.pw.ts`.
- sinks: SystemDO, AccountDO, UserDO writes; impersonation

### S5 Storage

- paths: `src/storage/**`, `src/entitlements/tokenManager.ts`
- reached by: S1–S4 and S6
- input: RPC arguments from the worker
- invariants:
  - I14 Session ids and invitation tokens are stored and looked up by hash only; provider secrets are encrypted with `TokenCipher` and never returned by list methods. Enforced: `UserDO`, `AccountDO`, `CredentialDO.list`.
  - I24 Deleting a user or account finishes or says it did not, and is final: every step succeeds or the deletion reports failure before storage is wiped (steps already done stay done, and a retry does the rest), and afterwards a marker makes the object refuse every write. A deleted user's own personal account is deleted with them when nobody else is in it (`AccountDO.removeDeletedUser`). Whether a user exists is asked with `UserDO.exists`, never by looking at the profile row. Enforced: `UserDO.delete`, `AccountDO.delete`, `src/storage/deleted.ts`, `SystemDO.deleteAccount`; `test/deletion.spec.ts`.
- sinks: SQLite, R2

### S6 Server-side requests, webhooks and cron

- paths: `src/externalFetch.ts`, `src/limitedBody.ts`, `src/auth/atproto/**`, `src/webhooks/**`, `src/entitlements/**`
- reached by: P1 (a handle or DID that names a server), P2
- input: URLs discovered from user input, provider and webhook bodies
- invariants:
  - I15 Every request to a server we don't control is `https:` with a timeout, and every body is read with a cap. Enforced: `fetchExternal`, `readJsonLimited` / `readTextLimited`; lint `BOUNDED_IO`.
  - I30 A refresh that fails is not repeated per request: each user has a stored retry schedule (a minute, doubling to an hour) taken in one step in the UserDO, and a provider failing for several users is paused in memory. Neither grants access: the cached value is honored only until the paid period plus grace is over. Enforced: `UserDO.claimEntitlementRefresh`, `loadEntitlements`, `src/entitlements/backoff.ts`; `test/entitlement_backoff.spec.ts`.
  - I31 A redirect from a server we don't control is followed only to `https:`, at most 5 times, and without the request's credentials when it leaves the origin; only a `GET` or `HEAD` is redirected, so a request body is sent to no address but the one it was meant for. Enforced: `fetchExternal` follows redirects itself (`src/externalFetch.ts`); `test/outbound_and_pictures.spec.ts`.
  - I32 No page loads an image from a server the app owner did not name. Stored pictures are copies in `IMAGE_STORAGE`, and no remote picture URL is stored or returned; handle suggestions show an avatar only from the hosts listed for the aggregator that answered, and the form's `img-src` lists those hosts only. Enforced: `finishLogin`, `UserDO.getProfile` / `forgetStoredPictureUrl`, `CredentialDO.hydrate`, `allowedAvatar` in `src/auth/atproto/typeahead.ts`; `test/outbound_and_pictures.spec.ts`.
  - I16 The Patreon webhook is authenticated by its signature before it acts. Enforced: `src/webhooks/patreon.ts`.
  - I22 Stored entitlements are the answer to the latest question asked of the provider: a write older than the stored one is dropped. Enforced: `UserDO.setEntitlements`, `CredentialDO.putEntitlements`, `refreshEntitlements` (`askedAt`).
- sinks: entitlement writes

### S7 Release pipeline

- paths: `.github/workflows/**`, `package.json`
- reached by: P8
- input: branches, tags, workflow dispatches
- invariants:
  - I17 A release is published only from `main`. Enforced: `.github/workflows/publish.yml`.
- sinks: `npm publish`

## Global invariants

- G1 Paths under `USERS_PATH` are built from `resolveUsersPath`, never written as `/users/`. Enforced: `src/usersPath.ts`; lint `USERS_PATH_ONLY`.
- G2 Nothing is served while a required setting or binding is missing: every path gets the "not fully configured" page (status 500), which lists required items by name and state only, never a value or an optional setting. Enforced: `src/configCheck.ts`, called first in `createStartupAPI`; `test/config_check.spec.ts`.
