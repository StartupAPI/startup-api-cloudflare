# Changelog

Notable changes to `@startup-api/cloudflare`. The full list of changes for each version is in the [GitHub releases](https://github.com/StartupAPI/startup-api-cloudflare/releases).

Read the "Upgrade notes" of every version between the one you run and the one you install. They list what an upgrade changes for the people using your application, such as being logged out.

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
