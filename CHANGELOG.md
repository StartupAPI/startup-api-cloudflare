# Changelog

Notable changes to `@startup-api/cloudflare`. The full list of changes for each version is in the [GitHub releases](https://github.com/StartupAPI/startup-api-cloudflare/releases).

Read the "Upgrade notes" of every version between the one you run and the one you install. They list what an upgrade changes for the people using your application, such as being logged out.

## Unreleased

### Added

- Key rotation without logging anyone out. `SESSION_SECRET_PREVIOUS` and `TOKEN_ENCRYPTION_KEY_PREVIOUS` hold the old value while it is replaced: cookies and stored tokens under it are still read, and everything new uses the current key. Session cookies move to the new key as people use the site.
- `npx startup-api-reencrypt` re-encrypts stored provider tokens under the current key through a new maintenance API (`/users/admin/api/maintenance/`), which accepts a system admin's session or the `MAINTENANCE_TOKEN` secret. See "Rotating keys" in the README.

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
