# Changelog

Notable changes to `@startup-api/cloudflare`. The full list of changes for each version is in the [GitHub releases](https://github.com/StartupAPI/startup-api-cloudflare/releases).

Read the "Upgrade notes" of every version between the one you run and the one you install. They list what an upgrade changes for the people using your application, such as being logged out.

## 0.13.19

### Upgrade notes

- **The origin no longer receives `X-StartupAPI-User-Id` unless you ask for it.** If your origin reads that header, either set `identityDelivery: { userId: true }` in `createStartupAPI()` before you upgrade, or switch to `X-StartupAPI-Account-Id`, which is still always sent. Without one of the two, the origin sees logged-in visitors without a user id. Nobody is logged out and nothing stored by Startup API changes.

### Changed

- `X-StartupAPI-User-Id` is opt-in (`identityDelivery.userId`). Application data belongs to the account, which can later have several members, so the account id is what the origin gets by default. See "Users and accounts: which id to store data under" in the README.

## 0.13.18

### Security

- Client-supplied headers spelled with underscores, such as `X_StartupAPI_User_Id`, are removed before a request reaches the origin, like the hyphen spelling. Origins built on PHP, WSGI, Rack or other CGI-style stacks read both spellings as the same header, so a logged-out visitor could pass a made-up user or account id to them.

### Added

- `INSECURE_LOOPBACK_COOKIES`, for testing in Safari on the local dev server. Safari drops `Secure` cookies on `http://localhost` and `http://127.0.0.1`, so no login could finish there. When set, requests to plain `http://` on a loopback host get their cookies without `Secure`. Nothing else changes, in production included.

### Changed

- Links and redirects to the profile page use `/users/profile`, like the other page addresses. `/users/profile.html` still works.

## 0.13.17

### Upgrade notes

- **Links to `/users/auth/<provider>` no longer start a login.** They show the login page (atproto: the handle form), where a button starts it. If your pages link straight to a provider, replace the link with a same-origin form that posts to the same URL (see "The `/users/` page" in the README), or link to `/users/`. The access policy now always sends visitors to `/users/`, even with a single login method.
- **A login that is in progress during the upgrade fails once** ("Login could not be verified"), because the flow cookies have new names. Users start it again. Nobody is logged out.
- **Removing a login method needs its `subject_id`.** `DELETE /users/api/me/credentials` takes `{ "provider": "...", "subject_id": "..." }` (both from `GET /users/api/me/credentials`). The profile page sends both.

### Security

- Another site could add its own login method to a logged-in visitor's account: a link to `/users/auth/atproto?handle=…` started a login at an atproto server the attacker runs, which approved at once, and the new login was added to the visitor's account. A login or a link now starts only with a `POST` from one of our own pages, which the cross-origin check covers.
- A login finishes only in the session it was started in, and adds a login method only then. A flow cookie planted in a browser, or left over from before a login or logout, is refused.
- Flow cookies use the `__Host-` prefix, so a sibling subdomain can't set them, and a flow older than 10 minutes is refused on the server, not only by the browser. A failed callback deletes the flow.
- atproto checks again, when the login finishes, that the account is hosted where its authorization server says. Before, a server an account had moved away from could still finish a login for it with a flow it had started earlier.
- The atproto handle form is never filled in from a link, and when you're logged in it says that continuing adds the account to yours.
- Removing a login method removes exactly the one chosen. With two logins of the same provider, it could remove the other one.

## 0.13.16

### Security

- Token refresh is one shared path for every provider. One refresh runs at a time for a login, so a refresh token is not spent twice. A refresh no longer resets the entitlements stored with the login. When a provider refuses a refresh token, the stored tokens are deleted and no more attempts are made, until the user logs in again. A failed refresh no longer writes the provider's error response to the logs.

### Added

- Google, Twitch and atproto tokens kept with `apiAccess` can be refreshed. atproto refreshes at the account's own server with a DPoP proof. Nothing uses these tokens yet: handing them to the application is a later change.

## 0.13.15

### Security

- Markup is built with an auto-escaping template tag (`safeHtml`) on the server, in the pages and in the power strip, and a lint rule rejects markup built any other way. No behavior changes: this makes a missed escape a lint failure instead of a cross-site scripting bug.

## 0.13.14

### Upgrade notes

- **Requests from other origins that act as a logged-in visitor now get a `403`.** This applies to `POST`, `PUT`, `PATCH`, `DELETE` and WebSocket connections to your origin. If pages on another origin (a sibling subdomain such as `www.example.com`, for example) post to this application as the logged-in visitor, list those origins in `csrf.trusted_origins`. Endpoints that expect a browser to post from another site, such as a payment return URL, go in `csrf.exempt_paths`. Nobody is logged out. See "Forged cross-origin requests (CSRF)" in the README.

### Security

- The worker refuses forged cross-origin requests to the origin when they carry a session. Before, only the routes under `/users/` were checked, and a page on a sibling subdomain could make a logged-in visitor's browser send a request that reached the origin with their identity headers.

## 0.13.13

### Upgrade notes

- **Everyone is logged out once.** Before this version, session IDs were stored in the clear and every cookie was encrypted with one shared key. Sessions created before the upgrade are ended, cookies from that time are no longer accepted, and the worker tells browsers to delete them. Users log in again as usual; accounts, memberships and login methods are not affected.
- **An admin who is impersonating a user during the upgrade** is logged out as well, and logs in again.
- **Stored provider tokens are cleaned up on the first request.** Tokens of configured providers that don't keep them (Google and Twitch without `apiAccess`) are deleted. Tokens that are kept (Patreon, and any provider with `apiAccess`) are encrypted. Tokens of a provider that is not configured are encrypted and kept.
- **Provider tokens were written to Workers Logs by earlier versions.** If others could read your logs, revoke this application's grants at the provider or rotate the provider's client secret.

### Security

- Provider tokens are stored only when something uses them, and encrypted at rest. They are no longer logged.
- Session IDs are stored as SHA-256 hashes.
- Session, OAuth state and atproto login-flow cookies each use their own key.
- Tokens are revoked at Google and Twitch when a login method is removed or a user is deleted.
