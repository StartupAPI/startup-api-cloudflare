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

## Output and XSS

Every value that comes from a user, an account or a login provider (names, emails, handles, account names, picture URLs, ids, error messages) is untrusted, including values an admin typed.

- Never put such a value into HTML without escaping it. Use the escaping function, never a hand-written `replace`:
  - Server (`src/`): `escape` from the `he` package. `renderSSR` escapes every `{{ssr:key}}` value for you; a key ending in `_html` is inserted as markup, so the function that builds it must escape each value itself.
  - Browser (`public/`): `escapeHtml()`. The pages and the power strip each carry a copy that must stay identical to `test/helpers/escapeHtml.canonical.js`; `test/escape_html.spec.ts` fails if a copy differs. Change the canonical file and every copy together.
- Prefer `textContent` (or `innerText`) over `innerHTML` when no markup is needed.
- `escapeHtml()` is only correct for element text and attribute values in quotes (`title="${escapeHtml(x)}"`). It does not make a value safe anywhere else:
  - Inline JavaScript: never interpolate a value into an `on*` handler (`onclick="fn('${id}')"`). Put it in a `data-*` attribute and read it with `this.dataset`.
  - URLs: escaping does not stop `javascript:` links. Build `href`/`src` from a fixed prefix or `encodeURIComponent`, or check the scheme first.
  - Always quote attribute values. Never interpolate into `<script>`, `<style>` or `style="..."`.
- When you add a place that shows user data, add a test with a payload such as `<img src=x onerror=alert(1)>` (see `test/ssr_escaping.spec.ts`).

## Implementation

- When coding new features, create tests that cover the new code
- Run code linting with `npm run lint` before commiting the code and fix the issues it highlights
