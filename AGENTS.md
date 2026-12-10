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

## Worker implementation

- Internal worker routes all start with `${usersPath}`, make sure to always prefix them
- Never override `.env` and `.dev.vars` files
- When calling DurableObjects from Workers or other DurableObjects, always use RPC instead of fetch()
- When generating DO stubs, always call stub variable to reflect which DO it refers to

## API

- All non-admin API paths start with `/${usersPath}/api/`
- All admin API paths start with `/${usersPath}/admin/api/`

## Implementation

- When coding new features, create tests that cover the new code
- Run code linting with `npm run lint` before commiting the code and fix the issues it highlights

## Security review

This package handles login, sessions, accounts and billing for every app built on it, and its pages and avatars are served from the app's own origin. Treat every change as security-sensitive. Before committing, review your diff against this checklist. When a change touches one of these areas, add a test that tries the attack and checks it fails, not only a happy-path test.

### Untrusted input

- Treat everything from the request as attacker-controlled: query, path segments, body, headers, cookies. That includes data from OAuth providers and from atproto PDSes and authorization servers, which are discovered from user input and can be run by an attacker.
- Validate request bodies with a strict zod schema that lists only the fields this caller may change (`.strict()`, so unknown keys are rejected). Never reuse a storage or admin schema for a user-facing endpoint.
- Never trust a client- or provider-supplied `Content-Type`. Identify files from their bytes (see `src/images/avatar.ts`).
- Strip `X-StartupAPI-*` headers from client requests before proxying. The origin trusts them for identity.
- Don't trust request headers as internal signals (for example `x-skip-worker`). A client can send any header.

### Authentication and sessions

- Every OAuth/OIDC flow must bind `state` to the browser (encrypted HttpOnly cookie, compared on callback before the code is exchanged) and use PKCE where the provider supports it.
- Never log a user in as an identity the provider didn't prove. For atproto, verify the token's `sub` resolves to an identity whose authorization server is the issuer that issued it.
- Validate the session (`getUserFromSession` / `validateSession`) before acting on it. A cookie that decrypts is not a valid session.
- Linking a credential to an existing user must only happen in a flow the user started and completed in this browser.
- Logout and impersonation must clean up every session cookie they create, and delete server-side sessions they no longer need.
- Session-related cookies: `HttpOnly; Secure; SameSite=Lax` (or stricter), narrowest `Path` that works, short `Max-Age` for transient flow state.

### Authorization

- Check permissions in the handler for the specific resource ID in the path (membership and role in _that_ account), not just "is logged in".
- Users must never be able to change their own plan, billing state, roles they don't already administer, or fields a login provider vouches for (email, `verified_email`, provider). Plans change only through the payment engine or the system-admin API.
- Admin routes go through `handleAdmin` and `isAdmin`. Don't add admin capabilities elsewhere. The one exception is the maintenance API (`src/handlers/maintenance.ts`), which also accepts the `MAINTENANCE_TOKEN` bearer token for scripts; keep it limited to maintenance that can't leak data.
- Access-policy rules match paths: make sure encoded, doubled-slash or differently-cased variants can't skip a rule.

### Output and XSS

- HTML-escape every user- or provider-controlled value in server-rendered HTML (`renderSSR` escapes by default; anything ending in `_html` must escape its own inputs with `he`).
- In page scripts, use `textContent`, or escape before assigning to `innerHTML`. Don't interpolate values into inline JavaScript (`onclick="fn('${id}')"`); pass them through `data-*` attributes.
- Serve user-uploaded content only as an allowlisted, browser-displayable type with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`. Never accept or serve SVG or HTML as an image.
- Redirect targets taken from input (`return_url`) must be checked to be same-origin.

### Server-side requests

- Fetches to user-supplied URLs (avatars, atproto discovery) must be `https:`, size-capped, and must not reach internal services. Keep the `global_fetch_strictly_public` compatibility flag.
- Cap request and download sizes before buffering, and cap decoded image dimensions.

### Stored data

- Store a secret only if something will use it. Provider OAuth tokens are kept only for entitlement providers and providers with `apiAccess` (`src/auth/tokenPolicy.ts`); everything else is used at login and discarded.
- Encrypt stored secrets you must keep with `TokenCipher` (bound to their row and column), and store only hashes of values you just need to recognize later (session IDs, invitation tokens).
- Never return secret columns from list or display methods (`CredentialDO.list()` strips them).
- When adding encrypted data, make sure the key rotation tooling re-encrypts it too.

### Secrets and crypto

- Never log or return secrets, tokens or session values, including whole objects that contain them (`console.log(credential)`). Error messages returned to users must not include them.
- Each kind of encrypted value gets its own derived key (`deriveKey(secret, purpose)`, `CookieManager.forPurpose`).
- Use `crypto.getRandomValues` / `crypto.randomUUID` for anything security-relevant, never `Math.random`.
- Compare secrets, signatures and state values in constant time.

### Reporting

If you find a security problem outside the change you're making, don't silently fix it in an unrelated PR and don't leave it unmentioned. Call it out in your summary (or open a separate PR or issue) with the file, the attack and its severity.
