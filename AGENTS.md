# Startup API Cloudflare App

This application uses Cloudflare Developer Platform, including Workers and DurableObjects to implement functionality that every web application needs on day zero.

## Setup commands

- Install deps: `npm install`
- Start dev server: `npm dev`
- Run tests: `npm test`
- Run prettier: `npm format`

## Code style

- TypeScript strict mode
- Single quotes, trailing comma
- Run `npm run format` to format the code after each prompt

## Script rules

- Every time you update wrangler.jsonc file, run `npm run cf-typegen` command
- After you update any code, run `npm run format` command

## Security fixes and upgrades before v1.0

Upgrades normally keep users logged in and their data intact. Until v1.0 there is one exception: a security fix may log users out, or drop state they can recreate by logging in again, when keeping it would keep the weakness.

- Use the exception only when the fix needs it, such as the fixes that come out of a security audit. It is not the default for a release, and a change that is not a security fix must not log anyone out.
- When it applies, do not keep the weaker path alive (an old key, an unhashed lookup, a fallback for old data) only to preserve existing sessions. End or delete what was stored unsafely when converting it in place would keep the exposure open.
- Never lose what users cannot recreate: accounts, memberships, billing state.
- Record it in `CHANGELOG.md`. Any release with such a change gets an "Upgrade notes" entry that says who is logged out or what is lost, and why. Say the same in the pull request description. Keep the README about how the feature works now: do not describe a one-time upgrade effect there.

## Worker implementation

- Internal worker routes all start with `${usersPath}`, make sure to always prefix them. Get it from `resolveUsersPath(env)` (`src/usersPath.ts`) or the `usersPath` you were given, never write `/users/` (lint refuses it in `src/`). `ASSETS_USERS_DIR` is the one exception: the `public/users/` directory files are fetched from. The pages read it from `data-users-path`, set by the server.
- Never override `.env` and `.dev.vars` files
- When calling DurableObjects from Workers or other DurableObjects, always use RPC instead of fetch()
- When generating DO stubs, always call stub variable to reflect which DO it refers to

## Pages

- Pages are rendered on the server. The response to the page's own URL already holds everything the visitor sees: the handler loads the data and builds the markup with `safeHtml`. No page loads as an empty shell and then asks an API for its content. This is not a single-page application, and must not become one.
- A page's script may ask an API for more of something the page already shows, when the visitor asks for it: a search in a picker, the next part of a long list. The page still arrives complete and usable without it, with the first part rendered by the server and a note that there is more. Never cut a list to what the server rendered first with no way to reach the rest: page it with links (`user_page`), or load more through the API (`offset`, `limit`, `X-Has-More`). Options and rows built in the browser are made with `textContent`, never markup.
- REST APIs are for changes (and for the app's own use), not for delivering a page. A page's script sends the change, then reloads or moves on, so the server renders the new state. Scripts stay small: they build no markup from data, and they never take an id from the page's address to build a request; the server writes the request path into the page (`data-path`) after checking the id.
- The system admin dashboard is the model: `src/handlers/adminPages.ts` (one function for each page, from plain data, so tests can render it), `public/users/admin/admin.js` (sends changes), and a Content-Security-Policy with `script-src 'self'` (`ADMIN_PAGE_CSP`), so there is no inline script and no `on*` attribute. New pages follow it. The older pages (`profile.html`, `accounts.html`) still fill parts in the browser from `data-ssr-*`; move them over when you change them, and add nothing new to that pattern.
- An id from the path or the body is checked to be an id (`ENTITY_ID`) and looked up in the index before it reaches a Durable Object, on pages and API routes alike: getting a stub for an id nobody has creates that object. A malformed id is a `400` from an API (a 404 page from a page), an id that names nothing a `404`. Input the caller got wrong is never a `500`, and a failure of ours is never a `400`.

## Documentation links

- The "not fully configured" page (`src/configCheck.ts`) links each required setting to the README heading that says how to set it (`docs` on each item, and the links under "What you get"), as `DOCS_URL` plus the heading's anchor. When you rename or move a heading, or move the documentation out of the README, update those anchors, `DOCS_URL` and `PROJECT_URL` (the footer link) in the same change. `test/config_check.spec.ts` fails when a link points at a heading the README does not have.
- A new required setting gets a heading under "Required settings" in the README and a `docs` anchor that points to it.

## API

- All non-admin API paths start with `/${usersPath}/api/`
- All admin API paths start with `/${usersPath}/admin/api/`

## Output and XSS

Every value that comes from a user, an account or a login provider (names, emails, handles, account names, picture URLs, ids, error messages) is untrusted, including values an admin typed.

- Build markup with the auto-escaping `safeHtml` tag: ``safeHtml`<td title="${name}">${name}</td>` ``. It escapes every `${...}` value, so a forgotten escape cannot happen. Never build markup with a plain template or string concatenation, and never call the escaping function by hand inside a `safeHtml` template (the value would be escaped twice).
  - Server (`src/`): `safeHtml` from `src/safeHtml.ts` (it escapes with `escape` from the `he` package). `renderSSR` escapes every `{{ssr:key}}` value for you; a key ending in `_html` is inserted as markup, so the function that builds it must return a `safeHtml` template (converted with `String()` where it is handed to `renderSSR`). Pages built in a handler are `safeHtml` templates too.
  - Browser (`public/`): `safeHtml`, built on `escapeHtml()`. The pages and the power strip each carry a copy of both that must stay identical to `test/helpers/escapeHtml.canonical.js`; `test/escape_html.spec.ts` fails if a copy differs. Change the canonical file and every copy together.
  - A value is inserted as markup only when it is itself the result of `safeHtml` (nested fragments, lists built with `.map()`, conditional attributes such as ``${isSelf ? safeHtml`disabled title="..."` : ''}``). Arrays are rendered item by item; `null`, `undefined` and `false` render as nothing.
  - `rawHtml()` inserts a string without escaping. Use it only for constant markup written in the source (an icon, a stylesheet): a string literal or an UPPER_CASE constant, never anything that contains a value.
  - The tag is not called `html` because Prettier rewrites the contents of templates with that tag, which changes the markup.
- Never assign a plain string or template to `innerHTML`, `outerHTML` or `insertAdjacentHTML`: only a `safeHtml` template, written at the assignment (``el.innerHTML = safeHtml`${this.menu(view)}` ``) so the lint rule can see it. Prefer `textContent` (or `innerText`) when no markup is needed.
- `npm run lint` enforces this: `no-unsanitized` on the browser files, and `no-restricted-syntax` rules (see `eslint.config.mjs`) against markup in untagged templates or concatenation and against `rawHtml()` with anything but a constant, in `public/` and `src/`. Do not disable these rules; restructure the code.
- Escaping (by `safeHtml` or `escapeHtml()`) is only correct for element text and attribute values in quotes (`title="${x}"`). It does not make a value safe anywhere else:
  - Inline JavaScript: never interpolate a value into an `on*` handler (`onclick="fn('${id}')"`). Put it in a `data-*` attribute and read it with `this.dataset`.
  - URLs: escaping does not stop `javascript:` links. Build `href`/`src` from a fixed prefix or `encodeURIComponent`, or check the scheme first.
  - Always quote attribute values. Never interpolate into `<script>`, `<style>` or `style="..."`.
- When you add a place that shows user data, add a test with a payload such as `<img src=x onerror=alert(1)>` (see `test/ssr_escaping.spec.ts`).

## Implementation

- When coding new features, create tests that cover the new code
- Run code linting with `npm run lint` before commiting the code and fix the issues it highlights
- Bump the version in `package.json` only when what the package ships changes: code, pages, configuration templates. A change to documentation or tests alone does not get a new version. Merging a version bump publishes a release, so every bump should be a release worth installing. Releases are published only from `main` (`.github/workflows/publish.yml`): its `check` job refuses any other commit, and only its `publish` job, in the `npm-publish` environment, holds the npm identity; that job installs nothing and runs no package scripts. Keep it that way.

## Security review

This package handles login, sessions, accounts and billing for every app built on it, and its pages and avatars are served from the app's own origin. Treat every change as security-sensitive. Before committing, review your diff against this checklist. When a change touches one of these areas, add a test that tries the attack and checks it fails, not only a happy-path test.

`THREAT-MODEL.md` states who can attack, what must hold, and what security audits should and should not report (for example, new request-path spellings only when well known to be exploitable). When a change adds a surface or an invariant, or the owners decide a class is not wanted, update it in the same change.

### Untrusted input

- Treat everything from the request as attacker-controlled: query, path segments, body, headers, cookies. That includes data from OAuth providers and from atproto PDSes and authorization servers, which are discovered from user input and can be run by an attacker.
- Validate request bodies with a strict zod schema that lists only the fields this caller may change (`.strict()`, so unknown keys are rejected). Never reuse a storage or admin schema for a user-facing endpoint.
- Never trust a client- or provider-supplied `Content-Type`. Identify files from their bytes (see `src/images/avatar.ts`).
- Strip `X-StartupAPI-*` headers from client requests before proxying, in every spelling an origin could fold into the same name: `isStartupAPIHeaderName` in `src/createStartupAPI.ts` ignores case and every character that is not a letter or a digit (CGI-style origins read `X_StartupAPI_User_Id` as the same header, and others fold `.` and more). The origin trusts them for identity. When a fix covers one spelling, path or encoding of an input, cover the whole class and test every variant.
- Strip the request-override headers too (`isRequestOverrideHeaderName`): headers that let an origin take another path, method or host than the request's own (`X-Original-URL`, `X-HTTP-Method-Override`, `X-Forwarded-Host`, ...). The access policy and the cross-origin check decide on the request's own path and method.
- The worker's own cookies never reach the origin: `stripStartupAPIHeaders` removes them from the `Cookie` header (`withoutOwnCookies`, `src/cookies.ts`). When you add a cookie, add its name to `isOwnCookieName`; `test/session_hygiene.spec.ts` checks the known ones.
- Don't use a request header as an internal signal: a client can send any header. The worker once skipped itself for requests carrying `x-skip-worker`, which let anyone bypass the access policy; that header is gone and must not come back in another form (`test/skip_worker_header.spec.ts`).

### Authentication and sessions

- Every OAuth/OIDC flow must bind `state` to the browser (encrypted HttpOnly cookie, compared on callback before the code is exchanged) and use PKCE where the provider supports it. A classic provider turns PKCE on with `usesPkce` (`OAuthProvider`). Nothing in a callback is acted on or shown, its `error` included, before `state` matched.
- A login server or PDS found from user input proves only what the protocol makes it prove (for atproto, the DID). Its other claims (email, `emailConfirmed`, handle, display name) are type-checked and stored as claims: an email as unverified, a handle only when it resolves back to the DID. Check a handle or DID with `normalizeHandle` / `isValidDid` before building a URL from it.
- When a provider also supports pushed authorization requests (PAR), use them. When it supports DPoP and we keep its tokens, bind the tokens with DPoP and store the key encrypted with them (`dpop_key`). atproto requires all three; see `AtprotoProvider`.
- The README table "Login security by provider" states which protections each provider offers and which we use. Update it in the same change when you add a provider, adopt a protection, or find that a provider's published metadata has changed.
- Never log a user in as an identity the provider didn't prove. For atproto, verify the token's `sub` resolves to an identity whose authorization server is the issuer that issued it.
- Validate the session (`getUserFromSession` / `validateSession`) before acting on it. A cookie that decrypts is not a valid session.
- Linking a credential to an existing user must only happen in a flow the user started and completed in this browser.
- A login or a link starts only with a `POST` from our own pages, which the cross-origin check covers. A `GET` to a start route shows a page and never starts a flow (`renderStartPage`), so a link from another site can't start one. A flow records the session it was started in (`sessionBinding`), and `finishLogin` refuses the callback in any other session. Flow cookies carry an issue time that is checked on the server, use the `__Host-` prefix (`src/auth/flowCookie.ts`), and are cleared when the callback fails. A new provider must keep all of this.
- Logout and impersonation must clean up every session cookie they create, and delete server-side sessions they no longer need. A login that replaces the browser's session cookie ends the session it replaces (`endSessions` in `finishLogin`). Deleting a session can fail: report it (the logout error page), never answer as if it worked. Removing a login method ends the sessions it created (sessions record `provider` and `subject_id` in their meta); keep both in the meta of any new kind of login session.
- A flow that reads state, awaits other work, and then writes or grants based on what it read must make the write conditional on what it read (a compare-and-set in the Durable Object that owns the row, such as `CredentialDO.putIfOwner`), and check again after its last await that what it granted still holds. `finishLogin` does both, so a login method removed during a login stays removed and leaves no session. Test the race by running the removal inside the flow (see `test/login_race.spec.ts`).
- A session or grant derived from another must be checked against its source on every use, not only when it is created. An impersonation session holds only while the admin's own session is live and the admin is still in `ADMIN_IDS` (`derivedSessionHolds` in `src/handlers/utils.ts`), so logging out, a removed login method, deleting the admin or removing them from `ADMIN_IDS` ends it. Impersonation never grants admin rights (`isAdmin` is false for it). A new kind of derived session or grant needs the same check, and a test for each way its source can end.
- Session-related cookies: the `__Host-` prefix (`SESSION_COOKIE`, `BACKUP_SESSION_COOKIE` in `src/handlers/utils.ts`, flow cookies in `src/auth/flowCookie.ts`), `HttpOnly; Secure; SameSite=Lax` (or stricter), narrowest `Path` that works, short `Max-Age` for transient flow state. Read cookies only with `parseCookies` / `readCookie` (`src/cookies.ts`): a name sent more than once counts as absent, so a cookie planted by a sibling subdomain can never be chosen over ours. The only place that removes `Secure` is the opt-in local-development wrapper in `src/loopbackCookies.ts` (plain `http://` to a loopback host only); don't add another.

### Authorization

- Check permissions in the handler for the specific resource ID in the path (membership and role in _that_ account), not just "is logged in".
- What an account's admins may see is not what its members may see. The member list and the billing status go to the account's admins (and system admins) only; a plain member gets the admins' names and the plan (`seesMembers`, `billingVisibleTo`). Leave such data out of the response; never send it and hide it in the page.
- Users must never be able to change their own plan, billing state, roles they don't already administer, or fields a login provider vouches for (email, `verified_email`, provider). Plans change only through the payment engine or the system-admin API.
- Decide who belongs to an account, and with which role, by asking the account: `memberRole`, `verifiedMemberships` and `verifiedCurrentAccount` in `src/accounts/membership.ts`. The UserDO's copy of memberships is written after the AccountDO's record and can be stale; it only says which accounts to ask. Lint refuses reading the copy anywhere else.
- Which login methods a user has is decided the same way: the provider's `CredentialDO` is the authority on who an identity belongs to, and the UserDO's `user_credentials` list is a copy written after it. Before the copy is used to decide something (that a login method is not the last one), bring it in line with the authority (`UserDO.reconcileCredentials`). When a call to the authority fails, ask it what is true before undoing anything: a call can fail after it did its work.
- Admin routes go through `handleAdmin` and `isAdmin`. Don't add admin capabilities elsewhere. Admin pages only show (`GET`); every change is a request to the admin API.
- Access-policy rules match paths: make sure encoded, doubled-slash or differently-cased variants can't skip a rule (`readPath` refuses the ambiguous ones), and that a rule covers every spelling an origin serves as the same page (`canonicalPath`: trailing slash, `/index.html`, `.html`). Refuse a path some origin could read as another (`readPath`) rather than guessing which one it means; a new spelling found goes into `readPath` or `canonicalPath` as a class, with a test in `test/policy_paths.spec.ts`. A list that waives a check (CSRF exemptions) matches exact spellings only (`matchPatternExact`), so widening it never waives the check for a route nobody listed.
- Never change state on a `GET` or `HEAD`. The cross-origin (CSRF) check in `src/handlers/csrf.ts` covers `POST`, `PUT`, `PATCH`, `DELETE` and WebSocket handshakes only. A new state-changing route under the users path is covered automatically; don't exempt one unless it authenticates the sender another way (the signed Patreon webhook).

### Output and XSS

- Check every place that shows user-, account- or provider-controlled values against the rules in [Output and XSS](#output-and-xss) above: markup built with the `safeHtml` tag, `rawHtml()` only on constants, nothing interpolated into inline JavaScript, URLs built safely.
- Serve user-uploaded content only as an allowlisted, browser-displayable type with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`. Never accept or serve SVG or HTML as an image.
- Every response under the users path gets `frame-ancestors 'none'` and `X-Frame-Options: DENY`, added in one place (`withFrameProtection`, `src/frameProtection.ts`). The CSRF check trusts our own pages, so they must never be framable. Don't serve a framework page from anywhere else.
- Redirect targets taken from input (`return_url`) must be checked to be same-origin. Use `sameOriginReturnUrl` (`src/returnUrl.ts`), the one place that decides; a value it refuses is dropped, never passed on for the browser to interpret.

### Server-side requests

- Every request to a server we don't control goes through `fetchExternal` (`src/externalFetch.ts`): it refuses anything but `https:`, aborts after a timeout, and follows redirects itself (`redirect: 'manual'` on every hop), so each hop is checked to be `https:`, there are at most `MAX_REDIRECTS`, and `Authorization`, `DPoP` and `Cookie` are not sent on to another origin. Only a `GET` or `HEAD` is redirected: a request that sends something (a token exchange, a revocation) fails on any redirect, so its body reaches only the URL it was sent to. Never let the runtime follow a redirect for you. Requests to the origin go through `fetchOrigin` in the same file, which refuses a URL that is not `https:` (`isAllowedOriginUrl`: plain `http:` only to this machine); the README section "Origin security" says what each origin option protects, so update it when one is added. Keep the `global_fetch_strictly_public` compatibility flag, so requests can't reach internal services.
- Read every request and response body with `readJsonLimited` / `readTextLimited` / `readTextPreview` (`src/limitedBody.ts`), with a cap that fits what the body holds; never `.json()`, `.text()`, `.formData()` or `.blob()`. Cap decoded image dimensions too: read them from the file's header with `readImageDimensions` (`src/images/dimensions.ts`) before the file is stored, decoded or served, and bound every loop over a file's structure by a constant, not by a length the file declares. A reader of a file format fails closed: anything it does not fully understand (an unknown marker, a walk that ran out of steps, a size kept somewhere it does not look) is "no size", never the best answer so far. A decoder is more forgiving than our reader, and a file built on that difference shows us one size and the decoder another.
- Never store or hand out a picture URL that points at another server. A provider's picture is copied into `IMAGE_STORAGE` at first login and its URL is dropped (`finishLogin`, `CredentialDO.hydrate`, `UserDO.getProfile`); pages build avatar URLs from the user or account id under the users path. The one place a browser loads a remote image is the atproto handle suggestions, from the avatar hosts listed for the aggregator that answered (`allowedAvatar` in `src/auth/atproto/typeahead.ts`), which are also the only hosts in the form's `img-src`. Never widen that to `https:`.
- `npm run lint` makes a bare `fetch()` and an unbounded body read an error in `src/` (outside those two files). Don't disable the rule; use the helpers.

### Stored data

- Store a secret only if something will use it. Provider OAuth tokens are kept only for entitlement providers and providers with `apiAccess` (`src/auth/tokenPolicy.ts`); everything else is used at login and discarded.
- Encrypt stored secrets you must keep with `TokenCipher` (bound to their row and column), and store only hashes of values you just need to recognize later (session IDs, invitation tokens).
- Look such a value up by its hash and nothing else. A fallback that also matches the stored value directly (for rows written before hashing, say) accepts a hash read from storage as if it were the secret.
- Don't copy a secret into another record to refer to it (an impersonation session pointing back at the admin's session): store its hash and compare hashes.
- Never return secret columns from list or display methods (`CredentialDO.list()` strips them).
- Refresh provider tokens only through `getValidAccessToken` (`src/entitlements/tokenManager.ts`). It runs one refresh at a time per credential, writes back only the token columns, and discards tokens only when the provider answers `invalid_grant`. Don't call a provider's `refreshToken` directly, and don't write refreshed tokens with `CredentialDO.put()`, which replaces the whole row.
- When adding encrypted data, make sure the key rotation tooling re-encrypts it too.
- Deleting a user or an account is a checked sequence (`UserDO.delete`, `AccountDO.delete`): each step succeeds or the deletion throws before anything is wiped, so it can be retried. Never catch and log a failed step there, and remove an index row (`SystemDO`) only after the object itself is gone. After the wipe the object keeps a marker (`src/storage/deleted.ts`) and refuses writes: a new method that writes to a UserDO or AccountDO must call `assertLive()` (or check `gone`), and a new check for "does this user exist" must use `UserDO.exists()`, since a wiped object gets an empty profile row again.

### Secrets and crypto

- Never log or return secrets, tokens or session values, including whole objects that contain them (`console.log(credential)`). Error messages returned to users must not include them.
- Each kind of encrypted value gets its own derived key (`deriveKey(secret, purpose)`, `CookieManager.forPurpose`).
- Use `crypto.getRandomValues` / `crypto.randomUUID` for anything security-relevant, never `Math.random`.
- Compare secrets, signatures and state values in constant time.

### Upgrades

- A security fix that has to end sessions or drop state users can recreate follows [Security fixes and upgrades before v1.0](#security-fixes-and-upgrades-before-v10): no weaker path kept alive for old data, and an "Upgrade notes" entry in `CHANGELOG.md`.
- A one-time clean-up of stored data must not destroy anything on a configuration mistake. Treat "not configured" as "leave it, but protect it", not as "delete".

### Reporting

If you find a security problem outside the change you're making, don't silently fix it in an unrelated PR and don't leave it unmentioned. Call it out in your summary (or open a separate PR or issue) with the file, the attack and its severity.
