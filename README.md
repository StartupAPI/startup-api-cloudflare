# Startup API Cloudflare App

[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

This application uses the Cloudflare Developer Platform, including Workers and DurableObjects, to implement foundational web application functionality. It acts as a transparent proxy for your application, allowing you to inject custom UI elements and intercept specific paths.

## Features

- **Transparent Proxying:** Forwards requests to your origin application
- **HTML Injection:** Uses `HTMLRewriter` to inject scripts and custom elements (like `<power-strip>`) into your HTML pages, and, when you opt in, the visitor's feature flags
- **Path Interception:** Intercepts requests to a configurable path to serve internal assets

## Installation

Start a new project with the **`npm create startup-api`** scaffolder. It generates a tiny Cloudflare Worker that pulls this framework in as the [`@startup-api/cloudflare`](https://www.npmjs.com/package/@startup-api/cloudflare) npm dependency — so you stay up to date with `npm update` instead of maintaining a fork of this repository.

```bash
npm create startup-api my-app -- --origin https://your-app-origin.com
cd my-app
npm run dev      # local dev at http://localhost:8787
npm run deploy   # deploy to Cloudflare
```

Run `npm create startup-api` with no arguments to be prompted for the project name and origin URL interactively. Useful flags: `--no-install` (skip `npm install`) and `--yes` / `-y` (non-interactive — requires a `name` and `--origin`).

What you get:

- A minimal `src/index.ts` that re-exports the worker plus a `wrangler.jsonc` you control. The framework ships as the `@startup-api/cloudflare` dependency, so your project stays small.
- A `.dev.vars` file with a random `SESSION_SECRET` for local development. For production, set your own with `npx wrangler secret put SESSION_SECRET`.
- Framework updates are just `npm update @startup-api/cloudflare` — no fork to rebase.

Then set the required `ORIGIN_URL` and any OAuth credentials (see [Configuration](#configuration-details) below) and run `npm run deploy`. See [create-startup-api](https://github.com/StartupAPI/create-startup-api) for full details.

### Automated deployments

`npm run deploy` deploys from your machine. To deploy automatically instead, push your scaffolded project to a GitHub repository and use either:

- **Cloudflare Workers GitHub app** — connect the repo to Cloudflare's [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) Git integration and Cloudflare builds and deploys on every push, no CI config to maintain.
- **A GitHub Actions workflow** — run [`cloudflare/wrangler-action`](https://github.com/cloudflare/wrangler-action) on push to deploy with Wrangler. Add a `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID`) repository secret so the action can authenticate.

Either way, set your production secrets (`SESSION_SECRET`, OAuth credentials) on the Worker in the Cloudflare dashboard or with `npx wrangler secret put` rather than committing them.

> **Working on the framework itself?** See [CONTRIBUTING.md](./CONTRIBUTING.md) for cloning and running this repository locally.

## Configuration Details

### How to set environment variables

- **Using Cloudflare Dashboard (Recommended):**
  1. Go to **Workers & Pages**
  2. Select your worker
  3. Navigate to **Settings** > **Variables**
  4. Click **Add variable** under **Environment Variables**
  5. Add `ORIGIN_URL` and any optional variables
  6. Click **Save and deploy**

- **Using `wrangler.jsonc`:**
  Add the variables to the `"vars"` object in your configuration file. See [Cloudflare documentation](https://developers.cloudflare.com/workers/wrangler/configuration/#environment-variables) for more details.

| Variable                    | Required | Default   | Description                                                                                                |
| :-------------------------- | :------- | :-------- | :--------------------------------------------------------------------------------------------------------- |
| `ORIGIN_URL`                | **Yes**¹ | N/A       | The base URL of your origin application (e.g., `https://your-app-origin.com`). Must be `https://`          |
| `ORIGIN_SECRET`             | No       | N/A       | Secret sent to the origin with every request (see below)                                                   |
| `USERS_PATH`                | No       | `/users/` | Where the package's pages, API and assets (like `power-strip.js`) live. `/auth` and `/auth/` mean the same |
| `AUTH_ORIGIN`               | No       | N/A       | Optional base URL for OAuth redirects (overrides request origin)                                           |
| `GOOGLE_CLIENT_ID`          | No       | N/A       | Google OAuth2 Client ID                                                                                    |
| `GOOGLE_CLIENT_SECRET`      | No       | N/A       | Google OAuth2 Client Secret                                                                                |
| `TWITCH_CLIENT_ID`          | No       | N/A       | Twitch OAuth2 Client ID                                                                                    |
| `TWITCH_CLIENT_SECRET`      | No       | N/A       | Twitch OAuth2 Client Secret                                                                                |
| `PATREON_CLIENT_ID`         | No       | N/A       | Patreon OAuth2 Client ID                                                                                   |
| `PATREON_CLIENT_SECRET`     | No       | N/A       | Patreon OAuth2 Client Secret                                                                               |
| `PATREON_WEBHOOK_SECRET`    | No       | N/A       | Secret for verifying Patreon webhook signatures                                                            |
| `ATPROTO_ENABLED`           | No       | N/A       | Set truthy (`true`/`1`/`yes`/`on`) to enable AT Protocol (Atmosphere) login                                |
| `INSECURE_LOOPBACK_COOKIES` | No       | N/A       | Local development in Safari only: see [Testing in Safari](#local-development-localhost-and-127001)         |
| `INSECURE_TEST_LOGIN`       | No       | N/A       | Local development and automated tests only: see [Testing without a provider](#testing-without-a-provider)  |

¹ Not required when the origin is reached through an `ORIGIN` [service binding](#reaching-the-origin-through-a-service-binding), or chosen per request with the [`origin` option](#choosing-the-origin-per-request).

### Required settings

The worker needs these five things before it serves anything. A project made with `npm create startup-api` has all the bindings in its `wrangler.jsonc` already; what is left to you is the origin and, for production, the session secret.

#### Origin

Where your application lives. One of:

- `ORIGIN_URL`: its base URL, `https://your-app-origin.com`. Set it as a variable (see [How to set environment variables](#how-to-set-environment-variables)). It must be `https://` (see [Origin security](#origin-security-what-each-option-protects)); `http://` is accepted only to localhost.
- An `ORIGIN` [service binding](#reaching-the-origin-through-a-service-binding), when the origin is another Worker.
- The [`origin` option](#choosing-the-origin-per-request), to choose the origin for each request in code.

#### Session secret

`SESSION_SECRET` is the key every cookie is encrypted with. Use a long random value, set it as a secret and never commit it:

```bash
openssl rand -hex 32
npx wrangler secret put SESSION_SECRET
```

For local development put it in `.dev.vars`. Changing it logs everyone out.

#### Image storage

Avatars are stored in an R2 bucket bound as `IMAGE_STORAGE`. Create a bucket and bind it:

```bash
npx wrangler r2 bucket create my-app-images
```

```jsonc
"r2_buckets": [{ "binding": "IMAGE_STORAGE", "bucket_name": "my-app-images" }],
```

See [Avatars and Cloudflare Images](#avatars-and-cloudflare-images) for what is stored there and how it is served.

#### Pages binding

The login, profile, account and admin pages are static assets served through a binding named `ASSETS`, with the worker running first:

```jsonc
"assets": { "directory": "./public", "run_worker_first": true, "binding": "ASSETS" },
```

#### Storage bindings

Users, accounts, the admin index and login methods are each kept in a Durable Object. All four bindings and their migrations are required:

```jsonc
"durable_objects": {
  "bindings": [
    { "name": "USER", "class_name": "UserDO" },
    { "name": "ACCOUNT", "class_name": "AccountDO" },
    { "name": "SYSTEM", "class_name": "SystemDO" },
    { "name": "CREDENTIAL", "class_name": "CredentialDO" },
  ],
},
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["UserDO", "AccountDO", "SystemDO", "CredentialDO"] }],
```

Your worker's entry file must export the four classes, as the generated `src/index.ts` does.

### When something required is missing

The worker checks, on every request, that everything it cannot run without is there: an origin (`ORIGIN_URL`, an `ORIGIN` service binding or the `origin` option), `SESSION_SECRET`, the four Durable Object bindings (`USER`, `ACCOUNT`, `SYSTEM`, `CREDENTIAL`), the `ASSETS` binding and the `IMAGE_STORAGE` R2 bucket. The origin URL must also be `https://` (see [Origin security](#origin-security-what-each-option-protects)). When one is missing, every path answers with status `500` and a page titled "This site is not fully configured". Nothing else runs: no page, no API route, no request to the origin.

The page is a checklist of those required items only, each marked as set or missing and linked to its part of [Required settings](#required-settings), so you can see what is left to do. It is public, so it never shows a value, which of the origin options is in use, or anything about optional settings and login providers. The missing items are also written once to the Worker's logs.

A [Worker Preview](https://developers.cloudflare.com/workers/configuration/previews/) is the usual place to meet this page: previews do not inherit the top-level bindings, so each binding has to be repeated in the `previews` block of the Wrangler configuration.

> AT Protocol (Atmosphere) login needs **no client secret** — it is a public OAuth client. Enable it either by setting `ATPROTO_ENABLED` truthy (a per-deployment switch) **or** through the `createStartupAPI` factory (see [AT Protocol / Atmosphere](#at-protocol--atmosphere-atproto) below). A factory `atproto: { enabled: false }` overrides the env flag, so a deployment can force it off.

> Google, Twitch and Patreon are on when their client id and secret are set. To turn one off without removing its secrets, pass `enabled: false` for it: `createStartupAPI({ providers: { twitch: { enabled: false } } })`. Its button, its login routes and its entitlement refreshes are then gone. People who are logged in stay logged in until their session ends, and stored tokens are kept, so turning it back on restores everything.

> Environment variables hold only credentials/secrets (OAuth client IDs and all secrets) plus the per‑deployment values `ORIGIN_URL`, `AUTH_ORIGIN`, `USERS_PATH`, `ADMIN_IDS`, and `ENVIRONMENT`. **All other configuration — OAuth scopes, Patreon campaign id, the access policy, entitlement freshness — is passed to the `createStartupAPI` factory** (see [Access policy & provider entitlements](#access-policy--provider-entitlements)).

### Setting up OAuth

#### Google

1. Go to the [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project or select an existing one
3. Navigate to **APIs & Services > Credentials**
4. Click **Create Credentials > OAuth client ID**
5. Select **Web application** as the application type
6. Add your authorized redirect URI: `https://<your-worker-url>/users/auth/google/callback`
7. Copy the **Client ID** and **Client Secret** and add them to your Worker's environment variables

#### Twitch

1. Go to the [Twitch Developer Console](https://dev.twitch.tv/console)
2. Register a new application
3. Add your authorized redirect URI: `https://<your-worker-url>/users/auth/twitch/callback`
4. Select **Website** as the category
5. Copy the **Client ID** and generate a **Client Secret** to add them to your Worker's environment variables

#### Patreon

1. Go to the [Patreon Developer Portal](https://www.patreon.com/portal/registration/register-clients)
2. Click **Create Client** and fill in your app details
3. Add your authorized redirect URI: `https://<your-worker-url>/users/auth/patreon/callback`
4. Copy the **Client ID** and **Client Secret** and add them to your Worker's environment variables

#### AT Protocol / Atmosphere (atproto)

atproto login is decentralized: there is **no central provider to register with and no client secret**. Instead the worker acts as a [public OAuth client](https://atproto.com/specs/oauth) identified by a client-metadata document it serves itself, and it discovers the right authorization server **per user** from their handle or DID — so it works with `bsky.social` and any self-hosted PDS alike, with no provider host hardcoded.

Because it has no secrets, atproto is enabled in one of two ways:

- **Env flag (no code):** set `ATPROTO_ENABLED` truthy (`true`/`1`/`yes`/`on`) — handy for toggling it per deployment (e.g. on in prod, off in preview) without touching code. This uses the default settings.
- **Factory config (for customization):** include its config key in `createStartupAPI` — an empty object is enough, and the optional fields below let you set the client name, resolvers, or scopes.

A factory `atproto: { enabled: false }` is an explicit opt-out that **overrides** the env flag, so a deployment can force the provider off.

```ts
import { createStartupAPI } from '@startup-api/cloudflare';

const api = createStartupAPI({
  providers: {
    atproto: {}, // including the key enables it — no client id/secret needed
    // All fields below are optional:
    // atproto: {
    //   clientName: 'My App',           // advertised in the client-metadata document (default "StartupAPI")
    //   plcUrl: 'https://plc.directory', // override the PLC directory for did:plc
    //   dohUrl: 'https://cloudflare-dns.com/dns-query', // override the DoH resolver
    //   scopes: 'account:email',         // extra permissions on top of the base `atproto` (this one adds the account email)
    //   useRootOAuthClientMetadata: false, // keep the client-metadata document under USERS_PATH (default: true, served at /oauth-client-metadata.json)
    //   customOAuthClientMetadataURL: '/oauth-client-metadata.json', // use your own self-hosted document as client_id (requires useRootOAuthClientMetadata: false)
    //   typeahead: ['https://public.api.bsky.app', 'https://typeahead.waow.tech'], // handle autocomplete hosts, tried in order (this is the default); false turns it off
    //   an entry can also be { host: 'https://search.example', avatarHosts: ['img.example'] } to say where its avatars may load from
    //   enabled: false,                  // explicit opt-out (e.g. for dynamically-built config)
    // },
  },
});

export default api.default;
export const { UserDO, AccountDO, SystemDO, CredentialDO } = api;
```

1. Enable it — set `ATPROTO_ENABLED` truthy, or include `atproto: {}` in the factory `providers` config (no client id/secret needed either way). A factory `enabled: false` forces it off.
2. Deploy over **HTTPS** with a stable hostname. The worker automatically serves its client metadata at `https://<your-worker-url>/oauth-client-metadata.json` (this URL is the OAuth `client_id`) and registers the redirect URI `https://<your-worker-url>/users/auth/atproto/callback`. See [Where the client-metadata document lives](#where-the-client-metadata-document-lives) if you'd rather not expose a root-level path.
3. That's it. When a visitor clicks **Login with your Atmosphere account**, they're asked for their handle (e.g. `alice.bsky.social`) or DID; the worker then resolves it through the full atproto discovery chain and redirects them to _their own_ server to sign in:

   ```
   handle ─▶ DID            (HTTPS .well-known/atproto-did, then DNS _atproto.<handle> via DoH)
   DID    ─▶ DID document   (did:plc via the PLC directory, did:web via the domain)
   DID doc─▶ PDS endpoint    (the #atproto_pds service)
   PDS    ─▶ auth server     (.well-known/oauth-protected-resource → oauth-authorization-server)
   ```

**Handle autocomplete.** As a visitor types into the handle field, the form suggests matching accounts with their avatar, display name and handle; picking one logs in with it. A PDS can't search the wider network, so suggestions come from aggregators that answer the `app.bsky.actor.searchActorsTypeahead` XRPC call — by default Bluesky's public AppView (`https://public.api.bsky.app`), then [`typeahead.waow.tech`](https://tangled.org/zzstoatzz.io/typeahead). The browser only talks to the worker (`/users/auth/atproto/typeahead?q=`), which tries the hosts in order and skips any that fails to answer (network error, 2.5s timeout, error status, or malformed body). Set `typeahead` to your own list of hosts, or to `false` to send nothing anywhere until the form is submitted. Suggestion avatars load in the visitor's browser straight from the aggregator's image host, and only from there: each aggregator has a list of avatar hosts (`cdn.bsky.app` for both defaults), the form's Content-Security-Policy allows images from those hosts and no others, and an avatar on any other host is left out of the suggestion (the suggestion itself still shows) with one warning in the worker log that names the aggregator and the host. To use your own aggregator, or to change the list for a default one, give the entry as `{ host: 'https://search.example', avatarHosts: ['img.example'] }`: host names only, no wildcards, paths or ports. An aggregator given as a bare URL that is not one of the defaults shows no avatars until you list its hosts; `avatarHosts: []` turns avatars off for that aggregator. Suggestions are listed below the **Continue** button (never over it) as buttons reachable with Tab or the arrow keys, and are announced to screen readers. **Continue** looks dimmed until the field holds a valid handle or DID (pressing it early explains what's missing), and says **Logging in…** while the visitor is redirected to their server; a picked suggestion replaces the field with that account. Without JavaScript the form works as before.

The flow uses PKCE, DPoP-bound (sender-constrained) tokens, and Pushed Authorization Requests (PAR) as required by the atproto OAuth profile. The PLC directory and DNS-over-HTTPS resolver are generic infrastructure and can be overridden via the `plcUrl` / `dohUrl` factory options; like every server the worker talks to during login, they must use `https:`.

**Local development.** On `http://localhost`, `127.0.0.1` or `[::1]` no authorization server can fetch the client-metadata document, so the worker uses the atproto [localhost client](https://atproto.com/specs/oauth#localhost-client-development) mode instead: the `client_id` is `http://localhost` with the redirect URI and scope in its query string, and nothing has to be served or registered. The spec requires an IP address in the redirect URI, so a login started on `http://localhost:8787` moves to `http://127.0.0.1:8787` and the session cookie is set there; open the site at `127.0.0.1` to stay logged in. The atproto spec defines this mode for development only.

##### Where the client-metadata document lives

The [atproto OAuth spec](https://atproto.com/specs/oauth) lets the client-metadata document live at any `https://` URL, but `/oauth-client-metadata.json` at the domain root is the recognized convention: the reference PDS consent screen shows **just your hostname** (`example.com`) for a `client_id` at that path, and the **full metadata URL** for any other path. That is why StartupAPI serves it at the root by default — the only route it claims outside `USERS_PATH`. Three modes:

| Mode                             | Config                                                                                                        | Document served by StartupAPI at                            | `client_id`                                              |
| :------------------------------- | :------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------- | :------------------------------------------------------- |
| Root (default)                   | `atproto: {}`                                                                                                 | `/oauth-client-metadata.json`                               | `https://<host>/oauth-client-metadata.json`              |
| Under `USERS_PATH`               | `atproto: { useRootOAuthClientMetadata: false }`                                                              | `/users/auth/atproto/client-metadata.json`                  | `https://<host>/users/auth/atproto/client-metadata.json` |
| Self-hosted (you serve the file) | `atproto: { useRootOAuthClientMetadata: false, customOAuthClientMetadataURL: '/oauth-client-metadata.json' }` | `/users/auth/atproto/client-metadata.json` (reference copy) | your URL (root-relative, or absolute `https://`)         |

In self-hosted mode StartupAPI does not claim the root path; copy the reference document it serves under `USERS_PATH` to your URL verbatim (it already carries your `client_id`, `redirect_uris` and `scope`) and keep them in sync when you change scopes. Setting `customOAuthClientMetadataURL` without `useRootOAuthClientMetadata: false` is a configuration error.

> **What the consent screen shows.** Authorization servers deliberately do **not** display `client_name` or a logo for clients they don't know — those fields are unverified and could impersonate another app — so Bluesky-hosted PDSes show your hostname only. A self-hosted PDS can opt in to showing your name by allowlisting your `client_id` in its `PDS_OAUTH_TRUSTED_CLIENTS` setting.
>
> **Changing the `client_id`** (switching modes, or upgrading from a version that served the document under `USERS_PATH`) invalidates existing atproto authorizations; users simply log in again.

#### Local development: `localhost` and `127.0.0.1`

Browsers treat `http://localhost:8787` and `http://127.0.0.1:8787` as two different sites with separate cookies, and the providers don't agree on which one they accept. A login has to start on the host its callback returns to, otherwise you don't end up logged in.

| Provider                                    | `http://localhost:8787`                 | `http://127.0.0.1:8787`                 |
| ------------------------------------------- | --------------------------------------- | --------------------------------------- |
| [Google](#google)                           | ✅ Works once the redirect URI is added | ✅ Works once the redirect URI is added |
| [Twitch](#twitch)                           | ✅ Works once the redirect URI is added | ❌ Not allowed by Twitch                |
| [Patreon](#patreon)                         | ✅ Works once the redirect URI is added | ✅ Works once the redirect URI is added |
| [atproto](#at-protocol--atmosphere-atproto) | ⚠️ Starts here, finishes on `127.0.0.1` | ✅ Works, nothing to register           |

- **Redirect URIs are per host.** Register `http://<host>:8787/users/auth/<provider>/callback` with the provider for each host you want to use. Twitch accepts plain `http://` only for `localhost`.
- **atproto always finishes on `127.0.0.1`.** Its localhost client mode requires an IP address in the redirect URI (see [Local development](#at-protocol--atmosphere-atproto) in the atproto section), so the session cookie is set there.
- **Leave `AUTH_ORIGIN` unset locally.** Redirect URIs then follow the host you are browsing on. With `AUTH_ORIGIN` set to `http://localhost:8787`, an atproto login completes on `127.0.0.1` but sends you back to `localhost`, where you are not logged in.
- **Pick the host by what you are testing.** Use `127.0.0.1` for Google, Patreon and atproto, including linking them to one user. Use `localhost` for Twitch.
- **Twitch and atproto can't be linked to the same user locally.** Linking needs the existing session cookie on the host where the callback arrives, and the two never share one. To test that, run the dev server behind a real `https://` hostname (for example a tunnel) and register that hostname with every provider; atproto then uses its normal mode.
- **Testing in Safari.** Logins don't finish in Safari on `http://localhost` or `http://127.0.0.1`, with any provider. Every login cookie is `Secure`, and Safari, unlike Chrome and Firefox, drops `Secure` cookies on plain `http://` even on this machine. Use Chrome or Firefox locally, use an `https://` tunnel, or set `INSECURE_LOOPBACK_COOKIES` to `true` in `.dev.vars` (or run `wrangler dev --var INSECURE_LOOPBACK_COOKIES:true`). With it, requests to `http://localhost`, `http://127.0.0.1` and `http://[::1]` get their cookies without `Secure`, and the `__Host-` flow cookies get a different name in the browser (a browser refuses a `__Host-` cookie without `Secure`). Requests over `https://` and to any other host are never changed, so the setting does nothing in production, but there is no reason to set it outside local development.

Replace `8787` with your dev server's port.

#### Testing without a provider

To try the pages with several users, without an account at a real provider, turn on the test login. In this repository, start the dev server with it on:

```sh
npm run dev:test-login
```

In an application built on this package, set `INSECURE_TEST_LOGIN` to `true` in `.dev.vars`, or run `npx wrangler dev --var INSECURE_TEST_LOGIN:true`.

The login page at `http://127.0.0.1:8787/users/` then offers **Test login (local development)**. It asks for a name (lowercase letters, digits, `-` and `_`, up to 32 characters) and logs you in as that test user: the same name is the same user every time, a new name is a new user. Test users have the display name "Test" plus the name, and no email. A test login can be linked to another login like any provider. To make a test user a system admin, copy its user id from the profile page (`/users/profile`) into `ADMIN_IDS` (`--var ADMIN_IDS:<user id>`). It suits automated browser tests too, such as Playwright driving the real pages.

Anyone who can reach a worker with this on can log in as any test user, so it works only on plain `http://` to `localhost`, `127.0.0.1` or `[::1]`. A deployed worker is reached over `https://` on its own hostname, so it never offers the test login, even with the flag set by mistake, and a request to a test login route there gets a 404. Its logins otherwise go through the same checks as every other provider: they start only with a `POST` from the login page, and `state` is bound to the browser.

#### Requesting additional scopes

Each provider requests the minimal scopes needed to sign a user in and read their basic profile. To request more (for example, to read a user's Patreon memberships), set the provider's `scopes` in the factory config (a string or array). The extra scopes are merged with the required base scopes:

```ts
import { createStartupAPI } from '@startup-api/cloudflare';

const api = createStartupAPI({
  providers: {
    // Adds `identity.memberships` on top of the base `identity identity[email]`
    patreon: { scopes: 'identity.memberships' },
  },
});
```

**atproto and email.** The base `atproto` scope carries no email — accounts are identified by their DID. Add the [`account:email` permission](https://atproto.com/specs/permission) to also read the account email (and its verification status) from the user's PDS at login, via an authenticated `com.atproto.server.getSession` call:

```ts
atproto: { scopes: 'account:email' },
```

The consent screen then additionally asks for email access, and the email is stored on the user's profile and credential like for the other providers. Without the scope — or if the PDS declines to share it — login still works and the email is simply absent.

#### Provider tokens and API access

By default, a provider's OAuth tokens are used once at login, to read the user's profile, and are **not stored**. Patreon is the exception: it keeps its tokens to refresh entitlements. To call a provider's API on users' behalf, opt that provider in with `apiAccess`:

```ts
providers: {
  google: { apiAccess: true, scopes: ['https://www.googleapis.com/auth/calendar.readonly'] },
},
```

With `apiAccess`, StartupAPI stores the provider's access and refresh tokens, encrypted. For Google it also requests offline access (a refresh token), and for atproto it stores the DPoP key the tokens are bound to. When a user removes a login method or an admin deletes a user, StartupAPI revokes that provider's tokens where the provider supports it (Google, Twitch) and then deletes them. Turning `apiAccess` off later clears the stored tokens on the next deploy.

### Login security by provider

Every provider logs users in with OAuth 2.0, but providers differ in which protections they offer on top of it. The table shows, for each protection, whether the provider offers it and whether StartupAPI uses it. Providers are ordered from the most protections to the fewest.

✅ used &nbsp;·&nbsp; 🟡 offered by the provider, not used yet &nbsp;·&nbsp; ➖ not offered: absent from the provider's published metadata and its documentation

| Protection                                                                         | What it stops                                                                    |  atproto  |   Google    |  Twitch   |  Patreon  |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | :-------: | :---------: | :-------: | :-------: |
| [Authorization code flow](https://www.rfc-editor.org/rfc/rfc6749#section-4.1)      | Tokens never pass through the browser's address bar                              |    ✅     |     ✅      |    ✅     |    ✅     |
| [`state` bound to the browser](https://www.rfc-editor.org/rfc/rfc9700#section-4.7) | A login started by someone else being finished in your browser (login CSRF)      |    ✅     |     ✅      |    ✅     |    ✅     |
| [PKCE](https://www.rfc-editor.org/rfc/rfc7636)                                     | A stolen or planted authorization code being redeemed                            |    ✅     |     ✅      |    ✅     |    ➖     |
| [Issuer check (`iss`)](https://www.rfc-editor.org/rfc/rfc9207)                     | A response from one login server being accepted as another's (mix-up)            |    ✅     |  🟡 [#168]  |    ➖     |    ➖     |
| [Pushed authorization requests (PAR)](https://www.rfc-editor.org/rfc/rfc9126)      | Login request parameters being read or changed in the browser                    |    ✅     |     ➖      |    ➖     |    ➖     |
| [DPoP](https://www.rfc-editor.org/rfc/rfc9449)                                     | A stolen token being used by anyone but the holder of our key                    |    ✅     | 🟡 ¹ [#168] |    ➖     |    ➖     |
| [Token revocation](https://www.rfc-editor.org/rfc/rfc7009)                         | A removed login or deleted user leaving a working grant behind                   |    🟡     |     ✅      |    ✅     |    ➖     |
| [Token refresh](https://www.rfc-editor.org/rfc/rfc6749#section-6)                  | Access tokens having to live long, or users having to log in again to renew them |   ✅ ²    |    ✅ ²     |   ✅ ²    |    ✅     |
| **In use / offered**                                                               |                                                                                  | **7 / 8** |  **5 / 7**  | **5 / 5** | **3 / 3** |

¹ Google binds refresh tokens only; its access tokens stay plain bearer tokens. This matters only when StartupAPI keeps Google's refresh token, which is with `apiAccess`.

² Refresh only applies to tokens StartupAPI keeps. By default it keeps none for these providers: they are used once at login and discarded. With `apiAccess` they are kept, and refreshed when something asks for a valid token. Handing those tokens to your application is not built yet ([#171]).

How the application proves its own identity also differs:

|                          | atproto                                                                                                                                                                                     | Google, Twitch, Patreon                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Client identity          | A public [client metadata document](https://atproto.com/specs/oauth#clients) served by the worker. There is no shared secret to leak; tokens are bound to a per-login key with DPoP instead | A client ID and client secret from the provider's console, sent when the code is exchanged |
| Who vouches for the user | Any server can host an account, so StartupAPI checks that the user ID in the token belongs to an identity hosted by the server that issued it                                               | The provider is the only authority for its own users                                       |

The [test login](#testing-without-a-provider) is not in these tables: it proves no identity, and works only on plain `http://` to this machine.

Reading the table:

- **atproto** offers the full set that current OAuth guidance asks for, because its [OAuth profile](https://atproto.com/specs/oauth) makes PKCE, PAR and DPoP mandatory, and StartupAPI uses all of it. Revocation at the user's server is not called yet.
- **Google** and **Twitch** logins use PKCE. Google also offers the issuer check and, since October 2026, DPoP for refresh tokens; using those is tracked in [#168].
- **Patreon** offers only the baseline, and StartupAPI uses all of it.

**How tokens are refreshed.** Stored tokens are refreshed when one is needed and has expired. Today that is Patreon's, for entitlement checks. Every provider goes through the same code path; atproto adds a DPoP proof signed with the stored key and sends the request to the account's own server.

- One refresh runs at a time for a login. A refresh token may work only once, so a second request waits for the first one's result instead of spending the token again.
- The new tokens replace the old ones, encrypted; nothing else stored for that login changes.
- If the provider refuses the refresh token (`invalid_grant`: revoked, expired or already used), the stored tokens are deleted and no more attempts are made. The user gets new ones by logging in again. Until then their last known entitlements are honored only up to the end of the paid period plus `entitlementGrace` (see [Keeping entitlements fresh](#keeping-entitlements-fresh)).
- Any other failure (a network error, a provider outage, a wrong client secret) leaves the tokens in place for the next attempt.

Independently of the provider, StartupAPI keeps provider tokens only when something uses them and encrypts them at rest (see [Provider tokens and API access](#provider-tokens-and-api-access)), and keeps the login `state` in an encrypted, HttpOnly cookie.

**How a login or a link starts and finishes.** The same rules apply to every provider:

- **Only our own pages start one.** A login, or adding a login method to the account you're logged in to, starts only with a `POST` from a page of this site: the login page, the power strip, the profile page, or atproto's handle form. Other sites, sibling subdomains included, are refused like any state-changing `/users/` request. A `GET` to `/users/auth/<provider>` never starts anything: it goes to the login page, or to the profile page (where you add login methods) when you're logged in. atproto shows its handle form instead, always empty: a `?handle=` in the link is ignored, so another site can't fill in an account for you to log in with. When you're logged in, the form says that continuing adds the account as a login method of yours. So a link or a hidden frame on another site can't log a visitor in to an account it chose, or add its own login method to the visitor's account, even with an atproto server that approves at once.
- **It finishes in the session it started in.** The flow records which session started it (or that none did), and the callback is refused when that changed. Only then is a new login method added to the logged-in account. A flow left over from before a login or logout, or one planted in the browser, can't add a login to someone else's account.
- **Flow cookies are host-only and short-lived.** They use the `__Host-` prefix, so no other subdomain can set them, and the worker refuses a flow older than 10 minutes, even with a cookie that someone kept. A failed callback deletes the flow.
- **atproto checks the account at the end, too.** The account in the token must still be hosted where the server that issued the token says, when the login finishes, not only when it started. A server an account has moved away from can't finish a login for it.

Where this comes from, so you can check it:

- The standards: [OAuth 2.0 (RFC 6749)](https://www.rfc-editor.org/rfc/rfc6749), [OAuth 2.0 Security Best Current Practice (RFC 9700)](https://www.rfc-editor.org/rfc/rfc9700), and the [OAuth 2.1 draft](https://datatracker.ietf.org/doc/draft-ietf-oauth-v2-1/), which folds PKCE into the core. [oauth.net](https://oauth.net/2/) has short introductions to each.
- What each provider offers, from the metadata its login server publishes: [Google](https://accounts.google.com/.well-known/openid-configuration), [Twitch](https://id.twitch.tv/oauth2/.well-known/openid-configuration), and for atproto each account's own server, for example [bsky.social](https://bsky.social/.well-known/oauth-authorization-server). Look for `code_challenge_methods_supported` (PKCE), `pushed_authorization_request_endpoint` (PAR), `dpop_signing_alg_values_supported` (DPoP), `authorization_response_iss_parameter_supported` (issuer check) and `revocation_endpoint`. Patreon publishes no metadata; its [API documentation](https://docs.patreon.com/#oauth) describes the plain authorization code flow only. Metadata can lag behind: Google documents DPoP ([announcement](https://developers.googleblog.com/en/announcing-dpop-support-for-google-oauth-securing-refresh-tokens/), [adoption guide](https://developers.google.com/identity/protocols/oauth2/resources/dpop-adoption)) without listing it there, so the documentation was checked as well.
- Provider documentation: [Google](https://developers.google.com/identity/protocols/oauth2/web-server), [Twitch](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/), [atproto](https://atproto.com/specs/oauth).

Checked against the providers' published metadata and documentation in December 2026.

[#168]: https://github.com/StartupAPI/startup-api-cloudflare/issues/168
[#221]: https://github.com/StartupAPI/startup-api-cloudflare/issues/221
[#171]: https://github.com/StartupAPI/startup-api-cloudflare/issues/171

### What is stored, and how it's protected

- **Provider tokens** (only for providers that keep them, see above) are encrypted with AES-256-GCM. Each value is bound to its credential, so it can't be copied to another row. The key derives from `TOKEN_ENCRYPTION_KEY` if you set one (`npx wrangler secret put TOKEN_ENCRYPTION_KEY`), otherwise from `SESSION_SECRET`. You can add `TOKEN_ENCRYPTION_KEY` later; tokens encrypted before still decrypt.
- **Session IDs** are stored as SHA-256 hashes. The session cookie holds the ID itself, encrypted, so a copy of the database isn't enough to log in as anyone, even together with `SESSION_SECRET`.
- **Cookies** (sessions, OAuth `state`, the atproto login flow) are encrypted with keys derived from `SESSION_SECRET`, a different key for each kind. Use a long random `SESSION_SECRET` (at least 32 characters, e.g. `openssl rand -base64 32`); the worker logs a warning when it's shorter.
- **Profiles** (name, email, the provider's profile data) and entitlements are stored as-is: they're shown in your app and the admin dashboard.

When a deployment first runs a version with this protection, it clears stored tokens for configured providers that don't keep them and encrypts the rest.

Upgrades normally keep users logged in. A release that fixes a security problem may end existing sessions when keeping them would keep the weakness; [CHANGELOG.md](CHANGELOG.md) says so under "Upgrade notes" for each release where that happens.

### Example `wrangler.jsonc` snippet:

```json
{
  "vars": {
    "ORIGIN_URL": "https://your-app-origin.com"
  }
}
```

### Reaching the origin through a service binding

When your origin is another Cloudflare Worker in the same account, bind it as `ORIGIN` instead of (or as well as) setting `ORIGIN_URL`:

```json
{
  "services": [{ "binding": "ORIGIN", "service": "your-origin-worker" }]
}
```

Requests to the origin then go straight to that Worker through the [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/), never over the public internet. That lets the origin Worker have **no public URL at all** (`"workers_dev": false` and no routes), so the only way to reach it is through Startup API and it can trust the `X-StartupAPI-*` headers it receives.

- With only `ORIGIN` set, the origin receives each request at its public URL and `Host` (for example `https://app.example.com/page`).
- With both set, requests go through the binding but are addressed to `ORIGIN_URL`, as before.
- Origin-sourced gate pages (`{ origin: '/path' }`) go through the binding too.

### Choosing the origin per request

To put one deployment in front of several origins, pass an `origin` function to `createStartupAPI`. It gets each request and returns the base URL of the origin to send it to, for example by hostname:

```ts
const api = createStartupAPI({
  // pr-42.previews.example.com → https://pr-42.origins.example.com
  origin: ({ url }) => {
    const m = url.hostname.match(/^pr-(\d+)\.previews\.example\.com$/);
    return m ? `https://pr-${m[1]}.origins.example.com` : null;
  },
});
```

- The function receives `{ request, url, env }` and may be async. It runs on every request that would go to the origin, after Startup API's own paths (`USERS_PATH` pages, the API and login), which keep working whatever it returns.
- Requests are addressed to the returned URL, with `Host` set to match, exactly as with `ORIGIN_URL`. It takes the place of `ORIGIN_URL`, so that variable isn't needed.
- Returning `null` or `undefined` means this request has no origin: the visitor gets a 404 and nothing is forwarded. Only return URLs you trust; never build one from unchecked parts of the request.
- The function is your code, and Startup API checks one thing about its answer: the URL must be `https://` (or `http://` to localhost). Any other URL gets that request a `502`, and nothing is sent. An error it throws, or a string that is not a URL, is not caught: handle those inside the function.
- With an `ORIGIN` service binding as well, requests still go through the binding, addressed to the returned URL. Origin-sourced gate pages use the returned origin too.

### Avatars and Cloudflare Images

Uploaded avatars, and the pictures fetched from login providers at first login, are identified by their content, not by the type the client or provider claims. A provider's picture is copied once, at first login, into your own storage; its URL is not kept anywhere (not in the profile, not with the login method), so no page ever loads a picture from a provider's or anyone else's server. If the copy fails, the user has no avatar until they upload one. SVG, HTML and anything that is not a raster image are refused, and avatars are served with headers that stop them from ever running script.

**User avatars are public.** `/users/api/users/<user-id>/avatar` serves a user's avatar to anyone who has the id, logged in or not, so your app can show any user's picture (next to a comment, in a member list) without extra checks. The user id is not a secret: your origin gets it in `X-StartupAPI-User-Id`, and it appears in account member lists. Don't let users upload a picture they expect to stay private. Account avatars (`/users/api/me/accounts/<account-id>/avatar`) are different: only members of the account can see them.

Resizing is optional and uses [Cloudflare Images](https://developers.cloudflare.com/images/). Add a binding named `IMAGES` to your Wrangler config to turn it on; nothing else is needed:

```jsonc
"images": { "binding": "IMAGES" }
```

|                  | With the `IMAGES` binding              | Without it                            |
| ---------------- | -------------------------------------- | ------------------------------------- |
| Stored avatar    | Cropped to 256×256, converted to AVIF  | The file as uploaded                  |
| Accepted formats | JPEG, PNG, GIF, WebP, AVIF, HEIC, TIFF | JPEG, PNG, GIF, WebP, AVIF            |
| Largest upload   | 10 MB, 50 megapixels                   | 1 MB, 16 megapixels, 8192 px per side |
| Cost             | Billed by Cloudflare per image         | None                                  |

If you upgrade an existing deployment and do not add the binding, avatars keep working but are stored unresized, with the 1 MB limit.

The pixel limits are checked against the width and height the file's own header declares, before the file is stored or handed to the binding. A small file can declare a huge canvas (a decompression bomb); without the binding nothing resizes it, so every browser that shows the avatar would have to decode it. An image whose size can't be read from its header is refused when it would be stored unchanged.

## How It Works

1. **Request Interception:** The worker receives all incoming requests
2. **Path Mapping:** If the request path starts with `USERS_PATH`, the worker serves assets directly from the `public/users/` directory
3. **Proxying:** All other requests are proxied to the origin: the `ORIGIN` service binding when one is configured, otherwise the URL from the `origin` option or `ORIGIN_URL`
4. **Injection:** For `text/html` responses, the worker injects a `<script>` tag and a `<power-strip>` custom element before serving the content to the user

### The `/users/` page

`USERS_PATH` itself (`/users/`) is the framework's front door, so people can log in even before your site shows the power strip:

- **Logged out:** a **Log in** page with a button for each configured login method. Add `?return_url=/some/page` (same-origin only) to come back there afterwards; otherwise users return to your home page.
- **Logged in:** it sends people on to `return_url`, or to the admin dashboard (admins) or their profile (everyone else).
- **Nothing configured yet:** it says which settings are missing.

When a page requires login, the access policy sends visitors to `/users/?return_url=…`. A plain link to `/users/` works as a "Log in" link anywhere on your site.

A login starts only when one of these buttons is pressed: it's a `POST` from this page (see [How a login or a link starts and finishes](#login-security-by-provider)). A link to `/users/auth/<provider>` lands on this page instead. To start a login with one click from your own page, use a form on the same origin:

```html
<form method="POST" action="/users/auth/google">
  <input type="hidden" name="return_url" value="/dashboard" />
  <button type="submit">Log in with Google</button>
</form>
```

### Logging out

Logging out is a `POST` to `/users/logout` (with an optional same-origin `return_url`), and it's refused from other sites like every state-changing `/users/` request. The power strip's Log out controls send that POST themselves. They stay ordinary links to `/users/logout`, so opening one in a new tab, or a page without JavaScript, gets a small "Log out?" page whose button sends the POST. To add your own logout control, link to `/users/logout?return_url=…` (users confirm on that page), or submit a form with `method="POST"` to the same URL to log out in one click.

### Framing

No page or response under `/users/` can be shown in a frame: each carries `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`. Requests from the framework's own pages pass the cross-origin check, so a page that another site (a sibling subdomain included) could frame would let it trick a visitor into clicking Remove, Make admin or Log out.

Your own pages are yours to decide. The power strip on them has account switching and Log out, so unless a page must be framed, send `frame-ancestors 'none'` (or `'self'`) from your origin too.

### Customizing the power strip

By default the worker injects its own `<power-strip>` pinned to the top-right corner of the page. If that overlaps your own menu or you simply want it somewhere else, **place a `<power-strip>` element in your own HTML**. When the worker sees one, it injects only `power-strip.js` (which defines the custom element) and leaves your element exactly where you put it — so you control placement and styling:

```html
<nav>
  <!-- ...your links... -->
  <power-strip></power-strip>
</nav>
```

- **`providers` is optional.** If you omit it, the worker fills in the active providers for you (e.g. `providers="google,twitch,patreon"`). Set it yourself to override which login buttons appear.
- **Prefer an explicit closing tag.** `<power-strip></power-strip>` and `<power-strip/>` are both detected, but per the HTML spec `<power-strip/>` is _not_ truly self-closing — the browser treats it as an open tag and nests the following content inside it. Use a closing tag (or place the element last in its container) to avoid surprises.
- **Script-only opt-out.** Use `<power-strip hidden>` to load `power-strip.js` (and its JS API) without rendering a visible strip.

### Compact account control for your own header

For apps with their own header or top bar, `variant="compact"` turns the power strip into a single account control sized for it: a **"Log in" pill** when signed out (a person icon and the words), and a **round avatar** when signed in that opens an **account menu** — name and email, account switching (when the user has more than one account), Account settings, Profile, Admin and Stop impersonating (when they apply), and Log out.

```html
<header>
  …
  <power-strip variant="compact"></power-strip>
</header>
```

- **One provider, one click.** With a single provider, "Log in" starts that login (a `POST`, like every login); with several it opens the provider dialog. Both log-in and log-out return to the page they were clicked on.
- **Right on the first paint.** The worker writes `auth-state="signed-in|signed-out"` onto the element from the request's session, and the component remembers the last profile it showed (name and picture only, in `localStorage`), so a returning visitor's control appears in its final shape before `/api/me` answers. The remembered profile is removed when the visitor logs out or the server says nobody is signed in. Pages that carry `auth-state` are sent with `Cache-Control: private`, since they now differ per visitor.
- **No request while hidden.** A compact control that is hidden (`display: none`) waits to call `/api/me` until it is shown.

**Theming.** Set the `--ps-*` custom properties on the element; declarations from your page win over the component's own light and dark defaults, so mapping them to your own variables makes it follow your themes:

| Property                                                                                                          | Used for                                                  |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `--ps-control-height`                                                                                             | The pill's height and the avatar's diameter (`2rem`)      |
| `--ps-font`, `--ps-font-size`                                                                                     | Text in the pill and the menu                             |
| `--ps-text`                                                                                                       | Pill text                                                 |
| `--ps-control-bg`, `--ps-control-border`, `--ps-control-hover-bg`                                                 | The pill                                                  |
| `--ps-accent`, `--ps-accent-contrast`                                                                             | The initials avatar (background and letters), checkmarks  |
| `--ps-avatar-bg`, `--ps-avatar-fg`                                                                                | The avatar before a name is known                         |
| `--ps-focus-ring`                                                                                                 | Keyboard focus outline                                    |
| `--ps-menu-bg`, `--ps-menu-text`, `--ps-menu-muted`, `--ps-menu-border`, `--ps-menu-shadow`, `--ps-menu-hover-bg` | The account menu (default to the `--ps-dialog-*` colors)  |
| `--ps-danger`, `--ps-warning`                                                                                     | Admin item; Stop impersonating and the impersonation ring |

**Parts** for anything the properties don't cover: `login`, `login-icon`, `login-label`, `avatar-button`, `avatar`, `avatar-image`, `badge`, `menu`, `menu-header`, `menu-item`, `account-item`, `menu-pending`. Hiding the label leaves a circle exactly the size of the avatar, for narrow headers:

```css
@container header (max-width: 30rem) {
  power-strip::part(login-label) {
    display: none;
  }
}
```

**Reserving its space.** The element is empty until `power-strip.js` loads. Reserve its box so nothing in your header shifts when it appears — the avatar's size, or the pill's when the worker says the visitor is signed out:

```css
power-strip[variant='compact']:not(:defined) {
  display: inline-block;
  width: 2rem;
  height: 2rem;
}
power-strip[variant='compact'][auth-state='signed-out']:not(:defined) {
  width: 5.25rem; /* measure your pill */
}
```

**JavaScript.** The element exposes `state` (`'signed-in'`, `'signed-out'` or `'unknown'`), `user`, `account`, a `ready` promise (the first server answer) and `refresh()`, and fires a bubbling, composed `power-strip:change` event whenever the sign-in state changes, with `{ state, source, user, account }` in `detail` (`source` is `server`, `hint`, `cache` or `fallback`). The full strip fires it too.

## Access policy & provider entitlements

StartupAPI can gate access to paths and forward the visitor's login/entitlement status to your origin so it can render gated UI. This is **provider-agnostic infrastructure**; only Patreon currently implements perk-level (benefit/tier) checks — Google and Twitch participate at the login levels only.

### Path-based access policy

Configure an ordered list of rules (first match wins) mapping a path pattern to a requirement, plus a `default` for unmatched paths. Requirement modes:

- **`bypass`** — raw pass-through: no credential check, no identity resolution, no headers, no power-strip injection. Client-supplied `X-StartupAPI-*` headers are still removed (see [Headers forwarded to the origin](#headers-forwarded-to-the-origin)).
- **`public`** — anyone; the session is resolved and identity/entitlement headers are forwarded when present.
- **`authenticated`** — any logged-in user.
- **`entitlement`** — a provider condition: Patreon `active_patron`, a specific `benefit` (perk) ID, or a `tier` ID.
- **`feature`** — a [feature flag](#feature-flags) enabled for the visitor (`{ mode: 'feature', feature: 'new_dashboard' }`). Anonymous visitors pass only for features rolled out to everyone.

Patterns are exact (`/special`), prefix (`/app/*`), or `/` (homepage only). Matching is case-insensitive, and ordinary percent-escapes are decoded once first, so `/%70remium/x` and `/PREMIUM/x` are covered by a `/premium/*` rule. A rule also applies to the other spellings, or aliases, that origins commonly serve as the same page: a trailing slash, a directory index (`/index`, `/index.html`, `/index.php`, `/default.aspx`, ...), a page extension (`.html`, `.htm`, `.php`, `.aspx`, `.jsp` and other server pages), and the front-controller prefix `/index.php/` that PHP frameworks route as the path after it. So a `/special` rule also gates `/special/`, `/special.html`, `/special.php`, `/special/index` and `/index.php/special`, and an `/app/*` rule gates `/index.php/app/x`. **Aliases only add requirements, they never open a page:** a request must satisfy both the rule for its spelling as written and the rule for its alias. A `public` rule for `/about` does not make `/about.php` public, since your origin may serve something else there; that spelling gets whatever its own spelling matches (the default, say). Set `aliases: false` in the policy to match spellings only. The request still reaches the origin as it was sent. CSRF exemptions (`csrf.exempt_paths`) are the exception: they waive a check, so they match only the spelling you list. Each rule's `on_unauthorized` is `login` (redirect to sign in; a visitor who is already signed in but lacks the requirement gets a 403, since signing in again cannot help), `forbidden` (403), `upgrade` (redirect to `upgrade_url`, e.g. a Patreon join page), or `gate` (serve an explainer page **in place**, with no redirect — see below). When no policy is configured at all, every path is treated as `public` (backward compatible).

#### Writing rules that hold

What the worker protects is the request path read the standard way: decoded once as RFC 3986 normalizes it, with the forms servers read differently refused (below), and the aliases above. Your origin can still have routes of its own (rewrites, a framework's routing rules) that serve a page under a spelling the policy can't know. So:

- **Use a strict default and list what is open.** With `default: { mode: 'authenticated' }` and the public pages listed, a spelling nobody thought of gets the default and fails closed. With a `public` default, it fails open.
- **Gate by prefix.** Put gated pages under a prefix (`/premium/*`) rather than listing exact pages: everything under it is covered however it is spelled. A prefix rule also covers the prefix itself with and without the trailing slash.
- **Check identity at the origin too for anything valuable.** The `X-StartupAPI-*` headers tell the origin who the visitor is; an origin that checks them for its premium pages doesn't depend on the policy matching every route it has.

#### Ambiguous paths are refused

Servers disagree about how to read some path forms, so a request could mean one page to the policy and another to your origin. When the policy has rules, such requests get a `400` and never reach the origin:

| Refused                                                                   | Example                                     | Flag to allow it              |
| ------------------------------------------------------------------------- | ------------------------------------------- | ----------------------------- |
| Encoded percent (double-encoding)                                         | `/a%252Fb`                                  | `allow_encoded_percent`       |
| Semicolon path parameters                                                 | `/a;x=1/b`, `%3B`                           | `allow_semicolon`             |
| Encoded slash                                                             | `/a%2Fb`                                    | `allow_encoded_slash`         |
| Doubled slash                                                             | `/a//b`                                     | `allow_double_slash`          |
| Backslash                                                                 | `/a%5Cb`                                    | `allow_backslash`             |
| Encoded period                                                            | `/a%2Eb`                                    | `allow_encoded_period`        |
| Encoded `?` or `#`                                                        | `/a%3Fb`                                    | `allow_encoded_delimiter`     |
| A segment ending in `.` or a space (Windows servers trim it)              | `/admin.`, `/a%20/b`                        | `allow_trailing_dot_or_space` |
| A character that case folding or Unicode normalization turns into another | `/adm%C4%B1n` (`ı`), fullwidth letters, `ß` | `allow_ambiguous_unicode`     |
| IIS stream names and 8.3 short names                                      | `/a::$DATA`, `/ADMINI~1`                    | `allow_windows_aliases`       |
| More path after a script (other than `/index.php/`)                       | `/run.php/premium`                          | `allow_script_path_info`      |
| Broken or non-UTF-8 escapes, control characters, `.` / `..` segments      | `/a%zz`, `/a%00`                            | Always refused                |

This follows the rule set of Spring Security's `StrictHttpFirewall`; Jakarta Servlet 6, Jetty, Envoy and Apache httpd refuse the same forms. The rule behind the table is that a path some origin could read as a different path is refused, not guessed at. Accented and non-Latin letters that fold only to themselves (`/café`, `/日本`) are fine. If your origin really uses one of them in its URLs, allow it in the policy and make sure the origin reads it the way the policy does (`%2F` and `//` are matched as `/`):

```ts
const accessPolicy = {
  rules: [{ pattern: '/app/*', requirement: { mode: 'authenticated' } }],
  ambiguous_paths: { allow_semicolon: true },
};
```

Patterns are checked the same way at startup. A pattern containing a refused form, such as `/caf%C3%A9/*` or `/a;b`, could never match a request, so the worker fails with an error naming it. Write patterns decoded (`/café/*`); a form you have allowed in `ambiguous_paths` is accepted in patterns too.

#### Serving a gate page in place (`on_unauthorized: 'gate'`)

Instead of redirecting, a denied request can serve an explainer page **at the requested URL** (no redirect, status `200` by default). The page shown depends on login state, so anonymous and logged-in-but-unentitled visitors can see different copy:

- **`anonymous`** (required) — shown to visitors who are **not** logged in (e.g. a "become a patron + log in" page).
- **`unentitled`** (optional) — shown to logged-in visitors who fail the requirement (e.g. a "pledge/upgrade" page). Falls back to `anonymous` when omitted.
- **`status`** (optional) — HTTP status for the served page; defaults to `200` to preserve typical explainer-page UX (set `403` if you prefer).

Each variant is a `PageSource` whose body comes from **either** the `ASSETS` binding **or** a path proxied from `ORIGIN_URL` — exactly one of:

- **`{ asset: '/early-access' }`** — a local file from `ASSETS` (resolved like other assets, `/early-access` → `early-access.html`).
- **`{ origin: '/early-access' }`** — a path proxied from `ORIGIN_URL`. The path must be reachable directly on the origin (the raw site, not behind this worker).

The gate config is set per rule via `gate`, or on the policy default via `default_gate`. The served gate page is produced inside the deny path, so it is not re-subjected to the access policy and no power-strip is injected — the page is expected to carry its own login CTA. Because nothing redirects, there is no loop risk.

```ts
const accessPolicy = {
  default: { mode: 'entitlement', provider: 'patreon', condition: { type: 'benefit', benefit_id: '<BENEFIT_ID>' } },
  default_on_unauthorized: 'gate',
  default_gate: {
    anonymous: { origin: '/early-access' }, // or { asset: '/early-access' }
    unentitled: { origin: '/pledge-needed' }, // or { asset: '/pledge-needed' }
    // status: 403, // optional; defaults to 200
  },
};
```

Admin users (those listed in `ADMIN_IDS`) bypass every `authenticated`/`entitlement` requirement and can reach those gated paths. `feature` requirements apply to admins like everyone else, so the gate always matches `X-StartupAPI-Features`; to try a feature as an admin, enable it for yourself in the admin dashboard. Their identity is still resolved and the usual identity/entitlement headers are forwarded to the origin — only the gate itself is skipped. (`bypass` paths remain a raw pass-through for everyone, with no identity resolution.)

The policy is passed to the factory as `accessPolicy` (see below). Example:

```ts
const accessPolicy = {
  rules: [
    { pattern: '/', requirement: { mode: 'public' } },
    {
      pattern: '/special',
      requirement: { mode: 'entitlement', provider: 'patreon', condition: { type: 'benefit', benefit_id: '<BENEFIT_ID>' } },
      on_unauthorized: 'upgrade',
      upgrade_url: 'https://www.patreon.com/yourpage',
    },
  ],
  default: { mode: 'entitlement', provider: 'patreon', condition: { type: 'active_patron' } },
};
```

### Headers forwarded to the origin

For non-`bypass` paths the worker forwards `X-StartupAPI-Authenticated`, `X-StartupAPI-Login-Provider`, a compact `X-StartupAPI-Entitlements` JSON, and (for Patreon) `X-StartupAPI-Patreon-Active` / `-Tiers` / `-Benefits` alongside the existing `X-StartupAPI-User-Id` / `-Account-Id`. When [feature flags](#feature-flags) are configured, `X-StartupAPI-Features` lists the ids of the features enabled for the visitor (comma-separated).

The origin can rely on these headers because the worker **removes every `X-StartupAPI-*` header the visitor sent** before forwarding a request, on every path (including `bypass` paths and origin-sourced gate pages). Other spellings are removed too: the comparison ignores case and every character that is not a letter or a digit, so `X_StartupAPI_User_Id`, `X.StartupAPI.User.Id` and `XStartupAPIUserId` go as well. PHP, WSGI, Rack and other CGI-style stacks read `-` and `_` alike as `HTTP_X_STARTUPAPI_USER_ID`, and other servers fold more punctuation when they map header names to variables. A header reaches the origin only if the worker set it, so a logged-out visitor can't pass a made-up `X-StartupAPI-User-Id`. The worker also removes the headers that some servers and frameworks let a request use to name another path, method or host than the one it was sent to: `X-Original-URL`, `X-Original-URI`, `X-Rewrite-URL`, `X-Override-URL`, `X-Forwarded-Path`, `X-Forwarded-Prefix`, `X-Forwarded-URI`, `X-Envoy-Original-Path`, `X-HTTP-Method-Override`, `X-HTTP-Method`, `X-Method-Override`, `X-Forwarded-Host`, `X-Forwarded-Server` and `X-Host`, in every spelling. The [access policy](#access-policy--provider-entitlements) decides on the request's own path, so an origin that routed by one of them could serve a gated page behind a rule that allowed another. The worker's own cookies are removed from the `Cookie` header as well: the session cookie, the impersonation backup cookie and the login flow cookies. Your origin learns who the visitor is from the `X-StartupAPI-*` headers and receives every other cookie unchanged; it never holds a value that could be used to act as the visitor. This only protects requests that come through the worker: make sure the origin can't be reached directly, or it can be sent any header. An `ORIGIN` [service binding](#reaching-the-origin-through-a-service-binding) lets the origin have no public URL at all; if it must keep one, use [`ORIGIN_SECRET`](#protecting-an-origin-with-a-public-url).

#### Protecting an origin with a public URL

When the origin has to stay reachable at its own URL, set an `ORIGIN_SECRET` (as a secret: `wrangler secret put ORIGIN_SECRET`). The worker then sends it as `X-StartupAPI-Origin-Secret` on **every** request it forwards, including `bypass` paths and origin-sourced gate pages. Give the origin the same value and have it refuse, or treat as logged out, any request without a matching header:

```ts
// In the origin (sketch): compare in constant time, and reject before trusting any X-StartupAPI-* header.
const sent = request.headers.get('X-StartupAPI-Origin-Secret') ?? '';
if (!timingSafeEqual(sent, env.ORIGIN_SECRET)) return new Response('Forbidden', { status: 403 });
```

Visitors can't forge or read it: like every `X-StartupAPI-*` header, a copy sent by the visitor is removed before the worker sets its own, and the worker never sends it back. It's worth setting even with a service binding, in case the origin's public URL is ever switched back on.

#### Origin security: what each option protects

There are two separate questions between the worker and your origin, and each option answers only some of them.

- **Does the origin know the request came from the worker?** If not, anyone can call the origin directly with made-up `X-StartupAPI-*` identity headers.
- **Does the worker know it reached your origin?** If not, something between the two receives every visitor's request, the identity headers and `ORIGIN_SECRET`, and can answer in the origin's place.

| Option                                                                        | Origin knows it is the worker                 | Worker knows it is your origin                        |
| :---------------------------------------------------------------------------- | :-------------------------------------------- | :---------------------------------------------------- |
| An `https://` origin URL (required)                                           | No                                            | Yes, as far as the hostname's certificate goes        |
| [`ORIGIN_SECRET`](#protecting-an-origin-with-a-public-url)                    | Yes, while the secret stays secret            | No                                                    |
| An `ORIGIN` [service binding](#reaching-the-origin-through-a-service-binding) | Yes, when the origin Worker has no public URL | Yes: the binding names one Worker in your own account |

- **The origin URL must be `https://`.** The worker refuses any other URL and sends nothing. For `ORIGIN_URL`, every request then gets the ["not fully configured"](#when-something-required-is-missing) page with status `500`. For a URL returned by the [`origin` option](#choosing-the-origin-per-request), that request gets a plain `502` and the reason is logged: the option is your code, so it is not reported as missing configuration, and `ORIGIN_URL` is not checked when the option is set, since nothing reads it. Plain `http://` is accepted only to `localhost`, `127.0.0.1` and `[::1]`, for local development, and when requests go through a service binding, where the URL is only an address and nothing travels over the network.
- **`https://` proves the hostname, not the owner.** The worker checks that the server holds a valid certificate for the hostname you configured. If that hostname stops being yours (a DNS record left pointing at a hosting app you deleted, which someone else then registers), that server receives your visitors' requests. Keep the origin's DNS record under your control, and remove it before you delete what it points to.
- **All origins behind one worker share `ORIGIN_SECRET`.** With the `origin` option, every origin it can return receives the same secret, so whoever controls one of them can call another directly, with that secret and any identity headers. Only return origins you trust equally (a per-pull-request preview built from a contributor's code is not one), or give the less trusted ones no access to the others' data.

#### Forged cross-origin requests (CSRF)

A page on another origin can make a visitor's browser send a request to your site. If that request carried the visitor's session, your origin would receive it with their identity headers and could act on it. So the worker refuses state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`, and WebSocket connections) that come from a page on another origin **and** carry a logged-in session, with a `403`, before they reach the origin. The framework's own routes under `/users/` are protected the same way.

| Request                                                      | Result                 |
| ------------------------------------------------------------ | ---------------------- |
| From your own pages                                          | Forwarded              |
| From another origin, visitor logged in                       | `403`                  |
| From another origin, no session (a public form, for example) | Forwarded as anonymous |
| No browser headers (webhooks, server-to-server, `curl`)      | Forwarded              |
| `GET` and `HEAD` (except a WebSocket connection)             | Not checked            |

"Another origin" includes sibling subdomains: `blog.example.com` is not `app.example.com`. The worker decides using the browser's `Sec-Fetch-Site` header, falling back to `Origin`; a page cannot set either one. Reads are not checked, so make sure your origin never changes state on a `GET`.

Adjust it with `csrf` in the [factory config](#configuring-via-the-factory):

```ts
createStartupAPI({
  csrf: {
    // Other origins whose pages may act as the logged-in visitor against your origin. The /users/ routes never accept them.
    trusted_origins: ['https://www.example.com'],
    // Origin paths that expect a browser to post to them from another site. Same syntax as policy patterns, but only the spelling listed matches.
    exempt_paths: ['/pay/return', '/hooks/*'],
    // Set to false to stop checking requests to the origin. The /users/ routes stay protected.
    protect_origin: true,
  },
});
```

This covers forged requests only. It does not replace input validation or authorization in your origin, and it cannot help if a script is injected into your own pages.

### Keeping entitlements fresh

Entitlements are fetched at login and then kept fresh per-provider via three mechanisms. **Durations** below are a named-unit object (`{ days: 1 }`, `{ minutes: 15 }` — units are summed) or a plain number of milliseconds.

- **TTL** (`entitlementTtl`) — lazily re-check on the request path when the cache is older than the duration, using the OAuth refresh token. **On by default** for entitlement providers: default **1 day for Patreon** (memberships change slowly; this backstops missed webhooks) and 15 min for other providers. Pass a Duration to tune it (`entitlementTtl: { hours: 6 }`), or `entitlementTtl: false` to disable (e.g. rely on the webhook only).
- **Cron** (`entitlementCron: { schedule }`) — a scheduled re-sync of all of a provider's credentials. Off by default. The `scheduled()` handler is only present when at least one provider enables cron; you must also add a matching `triggers.crons` to your wrangler config.
- **Webhook** (Patreon only, `entitlementWebhook: true`) — off by default. Provide `PATREON_WEBHOOK_SECRET` (a secret, in env) and point a Patreon webhook at `<your-worker-url>/users/webhooks/patreon` (signature verified with HMAC-MD5).

When a refresh fails (the user revoked the app at the provider, the provider refused the token, or it is down), the last known entitlements are honored for a limited time only: until the end of the period the user has paid for, plus a grace period (`entitlementGrace`, a Duration, default 3 days). For Patreon the paid period ends at the earliest next charge date among the paid memberships that grant something; free memberships have no paid period and don't count. Without one (entitlements cached by an older version, only free memberships, or a paid membership with no date), the grace period counts from the last successful check. After that the user has no entitlements until a refresh succeeds or they log in again. With `entitlementTtl: false` (webhook-only), the cache is trusted until it would lapse, then re-checked the same way.

**When a refresh doesn't work**, the provider is not asked again on every page load:

- **A retry schedule per user.** After a failed refresh, that user is asked about again a minute later, then after 2, 4, 8 minutes and so on, up to once an hour. The schedule is stored with the user's cached entitlements and cleared by the first refresh that works. It is separate from the time of the last successful check, which alone decides how long the cached value is honored.
- **No waiting while the cached value is still honored.** A request with a stale but still honored value is answered from the cache at once, and the refresh runs after the response. A slow or failing provider doesn't slow your pages, and a change (an ended membership) applies from the next request.
- **Once the honored period is over**, access is withheld and the refresh runs on the request, on the same schedule. Access comes back by itself on the first retry that works; nobody has to log in again unless the provider refused their token.
- **A provider that fails for several users in a row is paused** for 30 seconds (doubling up to 5 minutes while it stays down): nobody is asked about during the pause, and then one request probes it. This is kept in memory, per Worker isolate, and only saves calls: during a pause the cached value decides exactly as above. A refused token (`401`, `invalid_grant`) is that user's own problem and never pauses the provider.

The resync cron and the other outbound calls (login, token revocation, the origin) are not covered by this; see [#221] for the cron.

#### Finding your Patreon campaign id

`providers.patreon.campaignId` says which campaign's members count. Only memberships of that campaign are read; a membership of another campaign, or one whose campaign Patreon doesn't name, is ignored.

**It is required as soon as the access policy has a Patreon `entitlement` requirement** (`active_patron`, `benefit` or `tier`, in a rule or as the default). Without it the worker could not tell campaigns apart, and an active pledge to any creator on Patreon would open the rule. `createStartupAPI` throws in that case, so the deploy fails with a message naming the rule.

To find the id:

1. Open [your clients on Patreon](https://www.patreon.com/portal/registration/register-clients), as the creator who owns the campaign, and copy the **Creator's Access Token** of your client.
2. Ask Patreon for your campaigns:

   ```sh
   curl -H "Authorization: Bearer <CREATOR_ACCESS_TOKEN>" https://www.patreon.com/api/oauth2/v2/campaigns
   ```

3. The id is `data[0].id` in the answer (a number in a string, such as `"1234560"`):

   ```json
   { "data": [{ "attributes": {}, "id": "1234560", "type": "campaign" }] }
   ```

4. Pass it to the factory: `providers: { patreon: { campaignId: '1234560' } }`.

The Creator's Access Token is a secret: use it for this one request and don't put it in your code or configuration. The campaign id is not a secret.

Without an entitlement requirement in the policy, `campaignId` stays optional, but the `X-StartupAPI-Patreon-*` headers your origin receives then describe a pledge to any creator. Set it whenever your origin reads those headers.

### Login session lifetime

Login sessions are **separate** from entitlement freshness: how long a user stays logged in (authentication) is independent of how often their paid status is re-checked (authorization). A user can stay logged in for weeks while their entitlements are refreshed every few minutes via TTL/webhook — and a churned subscriber still loses access within the entitlement window regardless of session validity.

- **Default lifetime is 30 days** with a **rolling window**: on activity, once less than half the window remains, the session expiry is pushed forward and the `__Host-session_id` cookie's `Max-Age` is refreshed. Active users effectively never have to re-login; idle users expire after the window.
- The `__Host-session_id` cookie is a **persistent cookie** (`Max-Age`), so it survives browser restarts. The `__Host-` prefix makes the browser accept it only from your own host, over https, for the whole site: another subdomain of your domain can't set or replace it. A request that carries the cookie more than once is treated as logged out.
- Configure the window via the factory (`session.ttl` is a Duration):

```ts
const api = createStartupAPI({
  session: { ttl: { days: 30 } }, // default; lower/raise as needed (or a number of ms)
});
```

> **Breaking in 0.5.0:** entitlement freshness moved from the `freshness: { ttl, cron, webhook }` block to flat per-provider keys `entitlementTtl` / `entitlementCron` / `entitlementWebhook`; `entitlementTtl` is now **on by default** (1 day for Patreon) and takes a Duration or `false`. The default session lifetime went from a fixed 24h (no renewal) to a **rolling 30 days**, and `session_id` is now a **persistent cookie**.

### Closing sign-up

By default anyone who logs in with a login method you offer gets a user. To stop taking new users, set `registrationClosed`:

```ts
const api = createStartupAPI({
  registrationClosed: true,
});
```

- A login with an identity that belongs to no user creates nothing (no user, no account, no session) and shows a "Sign-ups are closed" page. The login page says sign-ups are closed.
- People who already have a user log in as before, and can link more login methods from their profile page.
- It applies to everyone, including someone who was sent an account invitation: they can accept it only if they already have a user.
- Turn it on after your own user exists. Nobody can sign up while it is on, the first admin included.

### Configuring via the factory

Environment variables hold only credentials/secrets and the per-deployment values (`ORIGIN_URL`, `AUTH_ORIGIN`, `USERS_PATH`, `ADMIN_IDS`, `ENVIRONMENT`). Everything else — provider scopes, Patreon campaign id, the access policy, entitlement freshness, plans and feature flags — is passed to `createStartupAPI(config)`. The plain re-export still works with defaults:

```ts
// Defaults — unchanged:
export { default, UserDO, AccountDO, SystemDO, CredentialDO } from '@startup-api/cloudflare';
```

```ts
// Custom configuration:
import { createStartupAPI } from '@startup-api/cloudflare';

const api = createStartupAPI({
  providers: {
    patreon: {
      scopes: 'identity.memberships',
      campaignId: '<CAMPAIGN_ID>',
      // entitlementTtl is on by default (1 day for Patreon); tune with a Duration or set false to disable.
      entitlementTtl: { hours: 12 },
      entitlementCron: { schedule: '0 */6 * * *' },
      entitlementWebhook: true,
    },
  },
  session: { ttl: { days: 30 } }, // optional; login session lifetime (default 30d, rolling)
  accessPolicy: {
    rules: [
      /* ... */
    ],
    default: { mode: 'public' },
  },
});

export default api.default; // includes scheduled() because cron is enabled
export const { UserDO, AccountDO, SystemDO, CredentialDO } = api;
```

(Remember to add `triggers.crons` to your wrangler config when enabling cron.)

## Feature flags

Feature flags decouple deploying code from releasing it (see [specs/features.md](./specs/features.md)). Define features in code and grant them through plans:

```ts
const api = createStartupAPI({
  features: [
    { id: 'new_dashboard', name: 'New Dashboard', description: 'The redesigned home page.' }, // off until granted by a plan or override
    { id: 'reports', name: 'Reports', rolled_out_to_all_users: true }, // on for everyone
    { id: 'legacy_export', name: 'Legacy export', emergency_shutdown: true }, // off everywhere
  ],
  plans: [
    { slug: 'free', name: 'Free' },
    { slug: 'pro', name: 'Pro', features: ['new_dashboard'] }, // unknown ids fail at startup
  ],
});
```

A feature is resolved in this order:

1. `emergency_shutdown: true` or `enabled: false` → **off**.
2. `rolled_out_to_all_users: true` → **on**.
3. Otherwise it depends on the context: an account has it when its plan lists it or an admin enabled it for the account; a user has it when an admin enabled it for the user or when their current account has it.

Steps 1–2 come from code config and need no storage reads, so rolled-out and disabled features are free. Account and user data is only read when at least one feature needs step 3. The global switches change with a deploy; per-account and per-user overrides are stored in the Durable Objects.

How your app sees them:

- **Origin requests:** the `X-StartupAPI-Features` header. A client-sent value is always replaced.
- **HTML pages**, when you opt in with `featureDelivery.html` (below).
- **Browser:** `features` in the `/users/api/me` response, the full list of enabled ids.
- **Access policy:** the `feature` requirement mode.
- **Worker code:** `import { Feature, hasFeature } from '@startup-api/cloudflare'`, then `await hasFeature(env, userId, 'new_dashboard')` or `await Feature.require('new_dashboard').isEnabledForAccount(env, accountId)`.

### Only the difference travels

An app can define hundreds of features, and most of them are the same for everyone: rolled out, or not released yet. Sending all of them with every request and page would be mostly noise. So by default StartupAPI sends only what differs from each feature's **baseline**, its release state `rolled_out_to_all_users`:

- `new_dashboard`: on for this visitor, although not rolled out (an override, or granted by the plan);
- `-reports`: rolled out, but off right now (`emergency_shutdown` or `enabled: false`).

Every other feature is at its baseline. Your origin knows the baselines because it ships the same feature definitions, so it rebuilds the full state from the delta: a feature is on if it's listed, off if it's listed with `-`, and otherwise at its baseline. Most visitors get an empty delta, or a few beta features. A feature your origin knows but the proxy doesn't (deployed to the origin first) is never in the delta, so the origin's own default applies.

```ts
createStartupAPI({
  features: [...],
  featureDelivery: {
    header: 'delta', // default. 'enabled': every enabled id (for origins that don't know the baselines). 'none': no header.
    html: false, // default. true: write the visitor's features into HTML pages.
  },
});
```

With `header: 'delta'` the header is comma-separated (`new_dashboard,-reports`) and is empty when nothing differs.

> **Changed in 0.9:** the header used to list every enabled id. Set `featureDelivery: { header: 'enabled' }` to keep that.

### Feature flags in HTML pages

A static page can't read request headers, so with `featureDelivery: { html: true }` the proxy writes the visitor's features into HTML responses from the origin, so the page knows its flags at first paint, before any script runs:

- `<html data-startupapi-features="new_dashboard -reports">`: the same delta, space-separated, so CSS can match a token with `~=`. The attribute is always written, empty when nothing differs, so a script can tell "the proxy ran" from "no proxy" (local development, preview deployments).
- Any element tagged `data-startupapi-feature="<id>"` gets `data-startupapi-feature-off` when that feature is off for the visitor and loses it when it's on. Elements with ids the proxy doesn't know are left as the origin sent them, so ship them in their default state (with `data-startupapi-feature-off` when the feature is off by default). It's a dedicated attribute rather than `hidden`, so it never clashes with your own scripts toggling `hidden` on the same element.

```html
<button data-startupapi-feature="new_dashboard" data-startupapi-feature-off>Try the new dashboard</button>
```

```css
[data-startupapi-feature-off] {
  display: none !important;
}
```

```js
const tokens = new Set((document.documentElement.dataset.startupapiFeatures ?? '').split(' ').filter(Boolean));
const isOn = (id, baseline) => (tokens.has(id) ? true : tokens.has(`-${id}`) ? false : baseline);
```

These pages differ per visitor, so they are sent with `Cache-Control: private`. Non-HTML responses are never touched.

Manage overrides in the admin dashboard (`/users/admin/`): the **Features** section lists each feature's status, with its `description` when it has one, and how many users and accounts have overrides, and each user's and account's page (`/users/admin/users/<id>`, `/users/admin/accounts/<id>`) has its feature checkboxes. Features that are shut down, disabled, rolled out to everyone, or (for accounts) granted by the plan can't be overridden there. In code, use `Feature.require(id).enableForAccount` / `removeForAccount` / `enableForUser` / `removeForUser` and `getAccountCount` / `getUserCount`. The dashboard's pages are rendered by the worker, so they arrive complete and can be bookmarked and shared; the lists are searched with `?user_q=` and `?account_q=` and shown 50 at a time (`?user_page=`, `?account_page=`). The user pickers on them search all users through the API as you type. They are sent with a Content-Security-Policy that allows no inline script. Changes made on them go through this admin API, which you can also call yourself:

| Method           | Path (under `/users/admin/api/`)                                    | Returns / does                                                                                                    |
| ---------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `GET`            | `features`                                                          | `{ total_users, total_accounts, features }`: definitions, state (`on` / `off` / `contextual`) and override counts |
| `GET`            | `accounts/:id/features`                                             | Each feature with `active`, `override`, and `plan` when the account's plan grants it                              |
| `GET`            | `users/:id/features`                                                | Each feature with `active` (through the current account), `override`, and the user's `accounts` that have it      |
| `PUT` / `DELETE` | `accounts/:id/features/:featureId`, `users/:id/features/:featureId` | Enable or remove an override                                                                                      |
| `GET`            | `users?q=&offset=&limit=`, `accounts?q=&offset=&limit=`             | A part of the list, newest first: at most 50 rows, and `X-Has-More: true` when more follow                        |

A malformed id answers `400`, an id that names no user or account `404`, and a body the route does not accept `400`.

## Teams and invitations

Every user gets a personal account at signup. When a user is deleted, their personal account is deleted with them, unless somebody else is a member of it. Whether an account can have more members comes from its plan's `max_members` (default `1`, a single-user account):

```ts
createStartupAPI({
  plans: [
    { slug: 'free', name: 'Free' }, // max_members: 1
    { slug: 'team', name: 'Team', max_members: 10 },
  ],
});
```

An account can have one **open** invitation (not yet accepted, revoked or expired) per open spot: its plan's `max_members` less the members it has. With 7 members on a 10-member plan, 3 invitations can be open. Past that, creating another one answers `409` until one is accepted, revoked or expires, or a spot opens up. The accounts page says how many more can be created and disables the button when there are none. Invitations left open when the spots shrink (a member added by a system admin, a smaller plan) stay, and can be accepted while there is room.

An account keeps a log of its latest 200 invitations, and every open one; older ones that are no longer open are removed. The log size is also the most invitations an account can have open at one time, which matters only for a plan with a very large `max_members`. To change it (1 to 1000):

```ts
createStartupAPI({
  invitations: { log_size: 500 },
});
```

On a plan that allows more than one member, account admins invite people from the accounts page (`/users/accounts`). An invitation is a single-use link that expires after 7 days. The person opens it, logs in if needed, and confirms **Join**; following the link alone never adds anyone, and joining stops at the plan's limit. Only a hash of the link's secret is stored. An invitation works only while the admin who made it is still an admin of the account (or a system admin): removing or demoting an admin revokes their pending invitations. Deleting a user removes them from every account they belong to, the same way; an account they leave with no members stays, for a system admin to delete. Account admins can't add people directly; system admins (`ADMIN_IDS`) can, through the admin dashboard or API, regardless of the plan limit.

| Method   | Path (under `/users/api/`)                               | Who                         | Does                                                                                                                                                                                                                                                                                                        |
| -------- | -------------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `me/accounts/:id/invitations` `{ name?, email?, role? }` | Account admin, system admin | Create a link for the named person (`role` 0 member, 1 admin): `{ id, url, name, email, role, expires_at }`. `409` when every open spot already has an invitation                                                                                                                                           |
| `GET`    | `me/accounts/:id/invitations`                            | Account admin, system admin | The invitation log and every open invitation (no links), each with `name`, `email`, `status` (`pending`, `accepted`, `revoked` or `expired`), `accepted_by`, `accepted_at`, `revoked_by` and `revoked_at`. The `X-Invitation-Limit` and `X-Invitation-Open-Spots` response headers say how many can be open |
| `DELETE` | `me/accounts/:id/invitations/:inviteId`                  | Account admin, system admin | Revoke a pending invitation. It stays in the list as `revoked` (`409` if it is not pending)                                                                                                                                                                                                                 |
| `POST`   | `me/accounts/:id/members` `{ user_id, role }`            | System admin                | Add a member directly                                                                                                                                                                                                                                                                                       |

`name` and `email` are both optional. They are the inviting admin's own note of who each link is for, so the list shows who has accepted and who hasn't. No email is sent, and the link works for whoever opens it: the note is not checked against the person who accepts.

The link itself is `/users/invite/:accountId/:token`: `GET` shows the confirmation, `POST` joins and switches to the account.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) for how to clone, run, test, and submit changes to the framework.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](./LICENSE) for details.
