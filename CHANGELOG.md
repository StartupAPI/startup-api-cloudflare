# Changelog

Notable changes to `@startup-api/cloudflare`. The full list of changes for each version is in the [GitHub releases](https://github.com/StartupAPI/startup-api-cloudflare/releases).

Read the "Upgrade notes" of every version between the one you run and the one you install. They list what an upgrade changes for the people using your application, such as being logged out.

## 0.14.3

### Added

- `registrationClosed: true` closes sign-up. A login with an identity that belongs to no user creates nothing and shows a "Sign-ups are closed" page; people who already have a user log in and link login methods as before. Off by default. See "Closing sign-up" in the README.

## 0.14.2

### Fixed

- `enabled: false` now turns off Google, Twitch and Patreon. The option was documented for every provider and read only for atproto: a provider with its client id and secret in the environment kept its login button and routes whatever the option said. Turned off, a provider has no button, starts and finishes no login, and refreshes no entitlements. Sessions that exist are not ended, and stored tokens are kept.

## 0.14.1

### Security

- The origin no longer receives the worker's own cookies. The session cookie, the impersonation backup cookie and the login flow cookies were forwarded with every proxied request, so an origin (or its logs) held values that work as the visitor against the worker. They are now removed from the `Cookie` header on every request to the origin, including `bypass` paths and origin-sourced gate pages. Every other cookie is forwarded unchanged.
- A login from a browser that already holds a session ends that session. Before, logging in again, linking another login method, or logging in during impersonation replaced the cookie and left the old session alive on the server, where a copy of the old cookie kept working until it expired.
- Logout reports a session it could not end. When deleting the session on the server failed, logout cleared the cookie and redirected as if it had worked. It now tries twice, and if the session is still there it answers with status `500` and a page that says so. The cookies are cleared either way.
- An access policy with a Patreon entitlement requirement (`active_patron`, `benefit` or `tier`) now needs `providers.patreon.campaignId`. Without a campaign id, memberships of every campaign were read, so an active pledge to any creator on Patreon satisfied an `active_patron` rule. `createStartupAPI` now throws when such a requirement is configured without one.
- Requests to other servers follow redirects under the same rules as the first request. Before, the runtime followed redirects on its own, so a login provider, an atproto server or a picture host could redirect a request to a plain `http:` address. Now every hop must be `https:`, at most 5 redirects are followed, and `Authorization`, `DPoP` and `Cookie` headers are not sent on when a redirect leaves the origin. A request that sends a body (a token exchange, a token revocation, an atproto pushed authorization request) is not redirected at all: it fails, so the client secret, login code or refresh token in it reaches only the address it was sent to.
- Handle suggestions on the atproto login form show an avatar only from the image hosts of the aggregator that answered (`cdn.bsky.app` for the two defaults). Before, the form allowed images from any `https:` host and showed whatever URL the aggregator returned, so an aggregator could make every visitor's browser contact a server of its choice on each keystroke. An avatar on another host is left out, with one warning in the worker log. `providers.atproto.typeahead` entries can be `{ host, avatarHosts }` to set the list.
- No picture URL from a login provider is kept. The picture is still copied into your storage at first login, but when that copy failed the provider's URL stayed in the profile, and it always stayed with the login method, and the admin dashboard loaded it. A URL already stored in a profile is removed. One stored with a login method is no longer returned by anything, and is deleted from storage at that user's next login with it. The admin user page now shows the user's own stored avatar (it showed the admin's own avatar for users who had one).
- The admin dashboard is rendered by the worker. Before, one page was sent for every admin address and its script took the user or account id from the address and put it, decoded, into admin API paths; a link with an id such as `x%2F..%2F..%2Faccounts%2F<id>` made a "user" page whose Delete button deleted an account. Now the server checks the id, renders the page, and writes each change's API path into it. An id that names nothing gets a `404` page. The pages have no inline script and are sent with `script-src 'self'`.
- Open invitations are limited to the account's open spots. An account admin could create invitations without end; each is a stored row and a working link. An account can now have one open invitation per open spot (its plan's `max_members` less the members it has): past that, creating one answers `409` until one is accepted, revoked or expires, or a spot opens up. The count and the insert happen together in the account, so parallel requests can't pass the limit. The invitation log keeps the latest 200 rows and every open invitation; older rows that are no longer open are removed. The log size is also the most invitations that can be open at one time, and can be set with `invitations.log_size` (1 to 1000).
- Avatars: the width and height an image declares are read from the file's own header before anything else is done with it, with or without the Images binding. Without the binding (the default), an avatar is stored and served unchanged, and a file of under 1 MB could declare a canvas of tens of thousands of pixels per side, which every browser showing it would have to decode. Such a file is now refused: an avatar stored unchanged must declare a size that can be read, of at most 16 megapixels and 8192 px per side. With the binding, a file over the 50 megapixel limit is refused before it is handed to the binding. A file whose size cannot be read with certainty is treated as unreadable: a JPEG with stray bytes between its segments, a GIF without a frame (a GIF's size includes its first frame, which browsers grow the canvas to), and without the binding an animated AVIF or one assembled from tiles.
- Reading an AVIF or HEIC file's type no longer depends on the length the file declares for its first box.
- Google and Twitch logins now use PKCE (S256). The authorization code is only worth something together with a secret kept in this browser's encrypted flow cookie, so a code that leaks, or one planted in another browser, can't be redeemed.
- An atproto email is never stored as verified. It comes from the account's PDS, which the account's owner chooses and can run, so its `emailConfirmed` proves nothing. A value that is not a string is not stored at all.
- An atproto handle is shown and stored only when both sides agree: the DID document names it and the handle resolves back to that DID. Before, a DID document could name any handle (someone else's domain), and the handle the PDS reported was taken as it came.
- The atproto callback checks `state` before it does anything else. An `error` and `error_description` in a link to the callback were shown on our error page without any flow having been started; they are now shown only when they answer the flow this browser started, and shortened.
- Handles and DIDs are checked on the server before any request is built from them. A handle is a DNS name and nothing more (no port, path, userinfo or IP address), `did:plc` has its fixed form, and a `did:web` host is a plain DNS name. This also applies to the DID a handle resolves to and to the account an authorization server returns.
- `return_url` is checked in one place, and a value the URL parser refuses is dropped. After a login or logout, a value such as `//[x` that failed to parse was sent to the browser as it was if it started with `/`.
- The accounts page no longer sends the member list to a member who is not an admin of the account. The page hid the list from them, but the response still carried every member's name, user id, role and picture. Such a member now gets a notice that only the account's admins can see the list, with the admins' names as people to ask, and nothing else about the other members. Account admins and system admins see the list as before.
- An account's billing status is sent only to its admins. The accounts page and `/users/api/me` gave every member the account's billing state: its status (such as `past_due` or `canceled`), the next billing date and the plan it would change to. A member who is not an admin now gets which plan the account is on, and nothing else about its billing.
- A member's role in a request body must be exactly `0` (member) or `1` (admin), and the body may hold nothing else. The role-change and add-member routes, for account admins and system admins, accepted any number and ignored extra keys.
- The power strip forgets the remembered name and picture as soon as the visitor is logged out. They stayed in `localStorage` after a logout from the full strip, after a logout through the server's own page, and after a session ended while the full strip was shown, so the next person at that browser was shown the previous person's name and picture until the server answered.
- Entitlement results are stored in the order the provider was asked, not the order the answers arrived. A refresh that asked Patreon just before a pledge was cancelled, and finished after the webhook for the cancellation, used to write the old "active" result back over the new one, and it then looked fresh until the next check.
- Two removals of login methods sent at the same time can no longer remove the last two. The check that one method must remain and the removal now happen in one step, so the second request is refused. A removal that fails part-way leaves the login method listed when it still works; when the failure came after the method was in fact removed (a lost reply), the removal is finished and its sessions end. The count of remaining methods is taken after the user's list is checked against the provider records, so a method that no longer exists is never counted as one that remains. The provider's tokens are revoked only after the removal has gone through, so the method that stays keeps working tokens.
- A failing entitlement refresh no longer multiplies across page loads. While a user's cached entitlements were stale but still honored, every request called the provider and waited for it, so an outage at Patreon (or a user who revoked the app) meant a provider call, and a slow page, on every load. Now each user has a retry schedule stored with their cached entitlements (one minute, doubling up to an hour), a stale but honored value is served at once while the refresh runs after the response, and a provider that fails for several users in a row is paused for a short time. Once the honored period is over, access stays withheld and is retried on that schedule, so it comes back within the hour after the provider recovers; before, the next attempt waited for the whole TTL (a day for Patreon).
- Deleting a user or an account now finishes or reports that it did not. Each step has to succeed before the next (leave the accounts, remove the login methods, delete the images, wipe storage), and a step that fails stops the deletion with an error before storage is wiped, so the admin can try again. The steps already done stay done (the user has left those accounts and lost those login methods), and the retry does the rest. Before, a login method that could not be removed was skipped: the user was wiped, and their next login through it came back under the deleted id.
- Deleting a user also deletes their own personal account (the one created at their first login), when nobody else is a member of it: its name, which holds the user's name, its picture and its plan and billing state. Before, it stayed in the admin list with no members. A personal account with other members, and every other account, is kept as before. If the account can't be deleted, the user's deletion stops and can be tried again.
- A deleted user or account stays deleted. A marker is kept after the wipe, and nothing can be written into the object any more. Before, work that was in flight during the deletion brought part of it back: an avatar upload stored a public image for the deleted id, and an entitlement refresh wrote the entitlements back. Entitlements are also stored only for a login method the user has. Every write to a deleted account is refused too (an invitation accepted during the deletion adds nobody), except a member leaving, and deleting it a second time succeeds, so a deletion whose last step failed can be finished.
- The check that a login method's user still exists could never fail, because a wiped object gets an empty profile row again when it restarts. It now asks for what only a real user has, so a leftover login method of a deleted user (also one deleted before this version) starts a new user.
- Deleting an account as a system admin removes it from the admin list only after the account itself is gone, and a plan change is reported as failed when it did not reach the account. Before, both reported success, with the account's data or old plan still in place.
- Deleting a user or account removes all of its images, not only the first 1000.
- The origin is reached over `https://` only. `ORIGIN_URL` and the `origin` option accepted any URL, so with an `http://` origin the visitor's request, the `X-StartupAPI-*` identity headers and `ORIGIN_SECRET` travelled unencrypted, where anyone on the path could read them or answer as the origin. Such a URL is now refused and nothing is sent: for `ORIGIN_URL`, every request gets the "not fully configured" page with status `500`; for a URL the `origin` option returns, that request gets a plain `502` and the reason is logged. Plain `http://` is still accepted to `localhost`, `127.0.0.1` and `[::1]`, and through an `ORIGIN` service binding. The README's new "Origin security" section says what `https://`, `ORIGIN_SECRET` and a service binding each protect against, and that all origins behind one worker share `ORIGIN_SECRET` and must trust each other.

### Changed

- The worker checks that everything it requires is configured: an origin, `SESSION_SECRET`, the Durable Object bindings, `ASSETS` and `IMAGE_STORAGE`. When something is missing, every path answers with status `500` and a welcome page with a checklist: each required item is marked as set or missing and linked to the part of the README's new "Required settings" section that says how to set it. The missing ones are also logged. Before, a worker without an origin or `SESSION_SECRET` answered `200` with its static files, which included the unrendered page templates, and a missing binding (easy to miss in a Worker Preview, which does not inherit bindings) only failed later inside a request. The page shows names only, never a value.
- The documentation page that an unconfigured worker served at `/` (`public/index.html`) is removed. The README covers the same ground.
- Admin dashboard: the lists are searched on the server (`/users/admin/?user_q=...&account_q=...`), dates without script are shown in UTC, and the Impersonate button is disabled on your own page.
- Admin dashboard: the user and account lists are shown 50 at a time with links to the older and newer pages (`user_page`, `account_page`); before, only the 50 newest could be seen. The pickers for an account's owner and for adding a member have a search box that finds any user, and load a long list a part at a time; before, they offered the 50 newest users only.
- Admin API: `GET users` and `GET accounts` take `offset` and `limit` (at most 50) and say in the `X-Has-More` header whether more rows follow.

### Fixed

- A user without a name no longer has the name `null` in member lists.
- An account created in the admin dashboard (or with `POST /users/admin/api/accounts`) with a plan now has that plan. Before, the plan was written only to the admin index, and the account stayed on `free`.
- The admin API checks every id before using it. A malformed user or account id answers `400`, and a well-formed id that names nothing answers `404`, on every route; before, a write to an id nobody had (a rename, a new member, an impersonation) went ahead and left data behind for an account or user that did not exist. A user id in a request body (a new member, an account's owner, the user to impersonate) must name a user in the same way.
- The admin API answers `500` when the request was fine and the server failed, and `413` for a body that is too large. Before, every failure was a `400`.
- An account whose plan is no longer configured is not moved to another plan when it is edited. The admin page's plan picker used to start on the first plan in the list, so renaming such an account changed its plan. The picker now starts empty and the form cannot be saved until the admin picks a plan.
- A user who changes their own name is listed and found under the new name in the admin dashboard. Before, the admin list and its search kept the name from their first login.
- The email a system admin sets for a user must be an address (or empty, to remove it). The admin form took any text, and so did `PUT /users/admin/api/users/<id>`; the form field is now an email input and the API answers `400` for anything else.
- The admin API refuses a plan that is not configured (`400 Unknown plan`) when an account is created or changed. Before, any text was stored as the account's plan.

### Upgrade notes

- An origin that read `__Host-session_id` (or the older `session_id`) from the `Cookie` header no longer receives it. Use the `X-StartupAPI-User-Id` and related headers, which are the supported way to identify the visitor. Nobody is logged out.
- An account that has more open invitations than open spots keeps them, and they can be accepted while there is room. It can't create another until it has fewer open invitations than open spots. An account's invitation log is cut to its latest 200 rows (and every open invitation) the next time an invitation is created; set `invitations.log_size` to keep more. Nobody is logged out.
- **Breaking:** if your access policy has a Patreon `entitlement` requirement and you have not set `providers.patreon.campaignId`, the worker throws at start and the deploy fails. Set it before upgrading; the README section "Finding your Patreon campaign id" shows where to get it. Nobody is logged out. Members of other creators' campaigns, who passed an `active_patron` rule before, lose that access the next time their entitlements are refreshed.
- `public/users/admin/index.html` is gone; the admin pages are built in `src/handlers/adminPages.ts`, with `admin.css` and `admin.js` beside them. If you serve a changed copy of the old page, move your changes over. Nobody is logged out.
- A stale but still honored entitlement is now served while it is refreshed in the background, so a membership that ended is noticed on the request after the one that triggered the refresh, not on that request itself. The honored period (paid period plus `entitlementGrace`) is unchanged. Nobody is logged out.
- A Google or Twitch login that was started before the upgrade and finishes after it (a window of at most 10 minutes) fails with a message to try again. Nobody is logged out.
- atproto users keep their accounts and sessions. An email already stored for them keeps the verified flag it has: nothing that was stored as verified is changed. Only users who sign up from now on get an atproto email stored as unverified. A handle that does not resolve back to their account is no longer shown.
- `/users/api/me` returns `account.billing.state` with only `plan_slug` for a member who is not an admin of the account. If your app read `status`, `next_billing_date` or `next_plan_slug` from it for every member, those are now present for account admins only. `plan_details` is unchanged. Nobody is logged out.
- A deployment that is missing a required binding now answers `500` on every path until it is added. That mostly concerns `IMAGE_STORAGE`: a worker without the R2 bucket used to run, and failed only when an avatar was read or uploaded. Add the bucket binding before upgrading (a Worker Preview needs it in the `previews` block). Nobody is logged out and nothing stored is lost.
- An origin URL that is not `https://` stops working: the site answers `500` on every path until `ORIGIN_URL` is an `https://` URL, and a request for which the `origin` option returns such a URL answers `502`. Local development against `http://localhost` is unaffected, and so is an origin reached through an `ORIGIN` service binding.
- If you set `providers.atproto.typeahead` to your own hosts as plain URLs, their suggestions show no avatars after the upgrade. Give each as `{ host: 'https://...', avatarHosts: ['...'] }` to show them. The two default hosts need no change.
- A user whose provider picture could not be copied at first login had the provider's URL as their picture in the admin dashboard; it is removed, and they have no avatar until they upload one. Stored avatars are kept. Nobody is logged out.

## 0.14.0

### Security

- `USERS_PATH` is read the same way everywhere, with its leading and trailing `/` added when missing. Before, a value such as `/auth` put the routes at `/authapi/...` and `/authauth/...`, outside the cross-origin (CSRF) check, which matched `/auth/`.
- Membership in an account, and the member's role, are now always asked of the account. Each user also keeps a copy of their memberships, written after the account's own record, and every account permission check, the `X-StartupAPI-Account-Id` header and account features used to read that copy. When updating it failed or raced (a removal during an invitation acceptance, a deleted account), a removed or demoted admin kept managing the account and the origin kept receiving the account they had left. Now the copy only says which accounts to ask, and a stale entry is corrected when it is read. An account avatar upload also checks again, once the upload has arrived, that the uploader is still an admin.
- Headers that some servers and frameworks let a request use to name another path, method or host (`X-Original-URL`, `X-Rewrite-URL`, `X-HTTP-Method-Override`, `X-Forwarded-Host` and the others listed in the README) are removed before a request reaches the origin, in every spelling. An origin behind IIS URL Rewrite or a PHP framework that reads `X-Original-URL` could otherwise serve a gated page for a request the access policy let through as a public one.
- No page or response under `USERS_PATH` can be framed any more: each now carries `frame-ancestors 'none'` and `X-Frame-Options: DENY`. The profile, accounts and admin pages had neither, so a page on a sibling subdomain could frame them and trick an admin into clicking Remove, Make admin or a feature override, which passed the cross-origin check because the request came from our own page.
- Access-policy rules now cover, or refuse, every remaining path spelling that some origin reads as a gated page. Before, `/index.php/premium/x`, `/premium./x` or `/prem%C4%B1um/x` skipped a `/premium/*` rule on an origin that reads them as `/premium/x`. Rules now also apply to `/x/index`, `/x/index.php`, `/x/default.aspx`, server-page extensions such as `/x.php`, and the PHP front-controller prefix `/index.php/x`. These get a `400` instead: an encoded `?` or `#`, a segment ending in a dot or a space, characters that case folding or Unicode normalization turns into others (dotless `ı`, the Kelvin sign, fullwidth letters), IIS stream and 8.3 short names, and more path after a script. Aliases now only add requirements: a request must satisfy both the rule for its spelling and the rule for its alias, so a `public` or `bypass` rule for `/x` no longer opens `/x/`, `/x.html` or `/x.php`, which an origin may serve as something else. `aliases: false` turns alias matching off.
- The session cookies are renamed `__Host-session_id` and `__Host-backup_session_id`. With the `__Host-` prefix, a browser accepts them only from this exact host, over https, with `Path=/` and no `Domain`, so a page on a sibling subdomain (anything else under your registrable domain) can no longer set its own session cookie for your site. Cookies are now read in one place, and a cookie name sent more than once counts as absent, so a planted copy can't be chosen over the real one.
- Releases are published only from `main`. The publish workflow refused nothing before: a dispatch on another branch, or a GitHub release whose tag pointed at an unreviewed commit, published that code to npm. Its install scripts and tests also ran with the npm publishing identity; now a read-only job tests, and the publishing job installs nothing.

### Fixed

- With a custom `USERS_PATH`, the profile, accounts and admin pages, their stylesheet and power strip, the link-another-login buttons, and the member avatars in account member lists use it. They pointed at `/users/` before, so they broke on any other path.

### Upgrade notes

- **Everyone is logged out once.** The old `session_id` cookie is no longer read, and the browser is told to delete it. Users log in again, and nothing else is lost: accounts, memberships and billing state stay. Admins who were impersonating someone are logged out too. The old cookie is not converted, because accepting it would keep the path a sibling subdomain could use.
- The origin no longer receives a client's `X-Forwarded-Host`, `X-Original-URL`, `X-HTTP-Method-Override` or the other override headers listed in the README. Requests through the worker never needed them: the worker is the proxy, and it sends the request's own host, path and method.
- With an access policy, a few more path forms get a `400`: an encoded `?` or `#`, a segment ending in a dot or a space, characters such as `ß` or fullwidth letters, `::$` and 8.3 short names, and a script followed by more path (other than `/index.php/`). If your site really uses one, allow it with the matching `ambiguous_paths` flag (README, "Ambiguous paths are refused"). A rule for `/x` now also gates `/x.php`, `/x/index` and `/index.php/x`. A `public` or `bypass` rule no longer opens the aliases of its page (`/x/`, `/x.html`, ...): they get the rule their own spelling matches. If you link to `/about/` and `/about` is listed as public, list `/about/` too or use `/about/*`.
- If your own app's code reads the `session_id` cookie (it shouldn't: use the `X-StartupAPI-*` headers), it now has to read `__Host-session_id`.

## 0.13.29

### Security

- Every request to a server the worker doesn't control (login providers, atproto PDSes and authorization servers, the PLC directory, DNS-over-HTTPS, typeahead and avatar hosts) goes through one helper that refuses anything but `https:` and gives up after 10 seconds. A PDS or server discovered from a handle could otherwise be reached over plain `http:`, or hold a login open by never answering.
- Every request and response body is read with a size cap. The atproto discovery, profile, session and handle lookups, the typeahead proxy and the login providers' token and profile responses no longer read an attacker-served body of any size into memory; the Patreon webhook refuses a body over 256 KB before hashing it; the login form and the JSON API refuse bodies over 8 KB and 64 KB even without a `Content-Length`. A lint rule now refuses an uncapped body read or a direct `fetch()` anywhere in the worker's code.

- An impersonation session now ends as soon as the admin who started it loses the right to it: when the admin logs out, their session expires, the login method they used is removed, their user is deleted, or they are removed from `ADMIN_IDS`. Before, it stayed valid for up to an hour after any of these. Impersonation also no longer grants admin rights, even when the impersonated user is an admin.
- A login that finishes after its login method was removed no longer brings the method back or logs in with it. The login writes the credential only if it still belongs to the user it read at the start, and ends the new session if the method was removed by the time it was created; the visitor sees "This login method changed while you were logging in". The same check stops two links of one new login method, finishing at once, from attaching it to two users.
- Access-policy rules cover the other spellings that origins commonly serve as the same page: a trailing slash, `/index.html` and a `.html` or `.htm` extension. Before, a page gated as `/special` could be reached as `/special/`, `/special.html` or `/special/index.html` on an origin that serves those as the same page (Express, Rails and Laravel do for the trailing slash; static hosts and `try_files` setups do for the file names). CSRF exemptions still match only the spelling listed.

### Upgrade notes

- A `plcUrl`, `dohUrl` or `typeahead` host that is not `https:` is refused. Use an `https:` URL for each.
- An access rule now also applies to `/x/`, `/x.html` and `/x/index.html` when it names `/x`. If your origin serves different content at those spellings and they should follow another rule, give that spelling a rule of its own above this one.

## 0.13.28

### Security

- Client-supplied headers that an origin could read as an `X-StartupAPI-*` header are removed in every spelling, not only with hyphens or underscores. The check ignores case and every character that is not a letter or a digit, so `X.StartupAPI.User.Id` or `XStartupAPIUserId` no longer reach the origin. An origin whose server folds `.` or other punctuation into `_` when it maps header names to variables would have read them as the identity headers this worker sets, so a logged-out visitor could pass a made-up user or account id.

## 0.13.27

### Changed

- Links to the accounts page use `/users/accounts`, like the profile page, and the profile page links to itself as `/users/profile`. The `.html` addresses still work.

## 0.13.26

### Security

- The admin console no longer offers an account status. Its Active / Suspended / Canceled choice was stored but nothing enforced it, so an admin could believe an account was suspended while its members kept full access. The admin API refuses a `status` field when creating or updating an account, and no longer returns one. Account suspension will come back once it is defined, including how an account gets out of it.

### Changed

- Billing no longer copies its stub subscription status into the system account index, which the console showed as the same Status. Plan changes are still copied.

### Upgrade notes

- Account statuses set in the admin console before this version stay in storage but are no longer shown or used. They never had an effect.

## 0.13.25

### Security

- Cached entitlements stop counting when they can't be refreshed for long. Before, a patron who cancelled and revoked the app at Patreon kept their tier and benefits, and any access gated on them, with no time limit: every failed refresh fell back to the last known value. Now the cached value is honored until the end of the period Patreon says they paid for (the earliest next charge date among the paid memberships that grant something; free memberships don't count) plus a grace period, then dropped until a refresh succeeds or they log in again. This applies with `entitlementTtl: false` too. Once dropped, a failing refresh is retried after the TTL (or the grace period), not on every request.

### Added

- `entitlementGrace` provider option (a Duration, default 3 days): how long past the end of the paid period cached entitlements are honored when they can't be refreshed.

### Upgrade notes

- Entitlements cached before this version carry no paid-through date. If a user's entitlements can't be refreshed, they lapse 3 days (or `entitlementGrace`) after their last successful check. Users whose refreshes work are not affected, and logging in again restores them.

## 0.13.24

### Added

- An opt-in test login for local development and automated tests: with `INSECURE_TEST_LOGIN` set, the login page offers **Test login (local development)**, which logs you in as a made-up user by name, without an account at a real provider. It works only on plain `http://` to `localhost`, `127.0.0.1` or `[::1]`, so a deployed worker never offers it, even with the flag set. See [Testing without a provider](README.md#testing-without-a-provider).

## 0.13.23

### Security

- Deleting a user removes them from every account they belong to. Before, their member row stayed: it kept their role and a seat, and an invitation they had made let them rejoin, as an admin, after logging in again as a new user. Their pending invitations are revoked too. An account left with no members is kept, so a system admin can still see and delete it. If an account can't be reached, the deletion fails and the user is kept, so it can be tried again; before, the user was deleted anyway.

## 0.13.22

### Security

- An invitation stops working when the admin who made it is removed from the account or is no longer an admin. Before, a removed admin could keep a pending invitation link and use it to rejoin, as an admin if that was the role on the link. Removing or demoting an admin now revokes their pending invitations, and an invitation is checked against its creator's current role when it is opened or accepted, which also covers links made before this version; the invitation list shows such links as revoked. Invitations made by system admins (`ADMIN_IDS`) keep working.

## 0.13.21

### Security

- Removing a login method ends the sessions that were created with it. Before, someone who had logged in with a login the user then removed (a compromised provider account, say) kept their session, and it renewed itself as long as it was used. Sessions now record the login that created them. Sessions from before this version end when any login of the same provider is removed.

### Fixed

- The profile page marks only the login you are logged in with as current. With two logins of the same provider, both were locked, so neither could be removed. The server-rendered Remove buttons also send which login to remove, as the page's script already did.

### Upgrade notes

- Sessions created before this version don't record which login of a provider they came from. When a user removes a login, every such session of the same provider is ended, including one in the browser they're using if they logged in with another login of that provider. They log in again; nothing else is lost. Sessions created after the upgrade end only when their own login is removed.

## 0.13.20

### Security

- A provider's `scope` is kept only when it is a string or a list of strings of normal size, at login and on token refresh. Before, an atproto authorization server, which anyone can run, could send a huge array of non-strings that made zod build one error per element ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)), and so exhaust the memory of the storage every atproto login uses. zod 3 has no fixed release; moving to zod 4 is a separate change.
- Responses from an atproto authorization server (pushed authorization, token and refresh) are read only up to 64 KB, and an error body only up to 1 KB for its message. Before, they were read into memory whatever their size.

## 0.13.19

### Security

- With `providers.patreon.campaignId` set, a membership counts only when Patreon names it as a membership of that campaign. Before, the entitlement request didn't ask Patreon for each membership's campaign, and a membership without one was counted, so a patron of another creator's campaign could pass `active_patron` gates.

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
