import type { StartupAPIEnv } from './StartupAPIEnv';
import { rawHtml, safeHtml } from './safeHtml';
import { isAllowedOriginUrl } from './externalFetch';

/**
 * The settings and bindings the worker cannot run without. When one is missing, every request gets
 * the "not fully configured" page with status 500 instead of failing later, somewhere inside a handler.
 *
 * The page is public, so it says only whether each required item is present: never a value, and never
 * which of several ways an item was configured. Optional settings do not belong here.
 */
export interface RequiredItem {
  /** What the item is for, in plain words. */
  label: string;
  /** What to set, as it is spelled in the Wrangler configuration. */
  setting: string;
  /** What it does for the app, in a sentence. */
  purpose: string;
  /**
   * The heading in the README's "Required settings" that says how to set it, as its anchor.
   * `test/config_check.spec.ts` fails when the README has no such heading: move or rename the
   * documentation and this together.
   */
  docs: string;
  /** That heading's title, shown in the link so it says where it leads. */
  docsTitle: string;
  ok: boolean;
}

/** Where the documentation lives. Every link on the page is this plus an anchor. */
/** The project's own page. */
export const PROJECT_URL = 'https://github.com/StartupAPI/startup-api-cloudflare';
export const DOCS_URL = `${PROJECT_URL}#`;

const ORIGIN_HTTPS_SETTING = 'an https:// origin URL (http:// only to localhost)';

/**
 * ORIGIN_URL must be `https:` when requests travel to it over the network. With an ORIGIN service
 * binding they don't (the URL only addresses the request), and with the `origin` option the URL is
 * known per request, where `originNotAllowedResponse` covers it. No ORIGIN_URL at all is the "Origin"
 * item's business, not this one's.
 */
function originUrlAllowed(env: Partial<StartupAPIEnv>): boolean {
  if (env.ORIGIN || !env.ORIGIN_URL) return true;
  try {
    return isAllowedOriginUrl(new URL(env.ORIGIN_URL));
  } catch (_e) {
    return false;
  }
}

/** The page for an origin URL, chosen per request by the `origin` option, that is not `https:`. */
export function originNotAllowedResponse(env: StartupAPIEnv): Response {
  const items = checkRequiredConfiguration(env, true).map((item) =>
    item.setting === ORIGIN_HTTPS_SETTING ? { ...item, ok: false } : item,
  );
  return notConfiguredResponse(items);
}

export function checkRequiredConfiguration(env: StartupAPIEnv, hasOriginResolver: boolean): RequiredItem[] {
  const e = env as Partial<StartupAPIEnv>;
  const storage = {
    purpose: 'Durable Object where the data lives.',
    docs: 'storage-bindings',
    docsTitle: 'Storage bindings',
  };
  // What the developer has to provide comes first: a value to choose, a secret to make, a bucket to
  // create. The bindings a generated wrangler.jsonc already has come last; they can still be missing
  // (in a Worker Preview, or a hand-written configuration).
  return [
    {
      label: 'Origin',
      setting: 'ORIGIN_URL, an ORIGIN service binding, or the origin option',
      purpose: 'Your app. The worker proxies requests to it.',
      docs: 'origin',
      docsTitle: 'Origin',
      ok: hasOriginResolver || !!e.ORIGIN || !!e.ORIGIN_URL,
    },
    {
      label: 'Origin over https',
      setting: ORIGIN_HTTPS_SETTING,
      purpose: 'Requests to your application are encrypted on the way.',
      docs: 'origin-security-what-each-option-protects',
      ok: originUrlAllowed(e),
    },
    {
      label: 'Session secret',
      setting: 'SESSION_SECRET',
      purpose: 'Encrypts login cookies.',
      docs: 'session-secret',
      docsTitle: 'Session secret',
      ok: !!e.SESSION_SECRET,
    },
    {
      label: 'Image storage',
      setting: 'IMAGE_STORAGE (R2 bucket binding)',
      purpose: 'R2 bucket for avatars. You need to create it.',
      docs: 'image-storage',
      docsTitle: 'Image storage',
      ok: !!e.IMAGE_STORAGE,
    },
    {
      label: 'Pages',
      setting: 'ASSETS (assets binding)',
      purpose: 'Login, profile, account and admin pages.',
      docs: 'pages-binding',
      docsTitle: 'Pages binding',
      ok: !!e.ASSETS,
    },
    { label: 'User storage', setting: 'USER (Durable Object binding)', ...storage, ok: !!e.USER },
    { label: 'Account storage', setting: 'ACCOUNT (Durable Object binding)', ...storage, ok: !!e.ACCOUNT },
    { label: 'System storage', setting: 'SYSTEM (Durable Object binding)', ...storage, ok: !!e.SYSTEM },
    { label: 'Login method storage', setting: 'CREDENTIAL (Durable Object binding)', ...storage, ok: !!e.CREDENTIAL },
  ];
}

// prettier-ignore
const PAGE_STYLE = `<style>
:root{--accent:#f6821f;--bg:#f8f9fa;--text:#2b2b2b;--muted:#636363;--card:#fff;--line:#e6e6e6;--code:#f1f1f1;--link:#b85a00;--ok:#1a7f37;--missing:#b42318;--missing-bg:#fff4f2}
@media(prefers-color-scheme:dark){:root{--bg:#1a1a1a;--text:#e6e6e6;--muted:#a8a8a8;--card:#2a2a2a;--line:#444;--code:#383838;--link:#ffab5c;--ok:#4cc26b;--missing:#ff8a7a;--missing-bg:#3a2522}}
*{box-sizing:border-box}
body{margin:0;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--text);background:var(--bg)}
a{color:var(--link);text-decoration:underline;text-underline-offset:2px}
a:hover{text-decoration-thickness:2px}
a:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:2px}
code{font:.9em ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--code);padding:.1em .35em;border-radius:4px}
header{background:linear-gradient(135deg,#2c2c2c,#4a4a4a);color:#fff;padding:2.5rem 1rem;border-bottom:4px solid var(--accent)}
header div,main{max-width:46rem;margin:0 auto}
header h1{margin:0 0 .4rem;font-size:2rem;display:flex;align-items:center;gap:.5rem}
.bolt{flex:none;width:1.15em;height:1.15em;fill:#fc0;filter:drop-shadow(1px 1px 1px rgba(0,0,0,.5))}
header p{margin:0;font-size:1.1rem;color:#e3e3e3}
main{padding:1.5rem 1rem 3rem}
section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:1.25rem 1.5rem;margin-top:1.25rem}
h2{margin:0 0 .5rem;font-size:1.25rem}
.progress{color:var(--muted);margin:0 0 .75rem}
ul{margin:0;padding:0;list-style:none}
.items li{display:flex;gap:.75rem;align-items:flex-start;padding:.7rem .6rem;border-top:1px solid var(--line)}
.items li.missing{background:var(--missing-bg);border-radius:6px}
.mark{flex:none;width:1.5rem;font-weight:700;font-size:1.1rem;text-align:center}
.ok .mark{color:var(--ok)}.missing .mark{color:var(--missing)}
.what{flex:1;min-width:0}
.what b{display:block}
.what span{display:block;color:var(--muted);font-size:.93rem}
.state{flex:none;text-align:right;font-size:.93rem;color:var(--muted)}
.missing .state b{display:block;color:var(--missing)}
.features li{padding:.25rem 0 .25rem 1.4rem;position:relative}
.features li::before{content:"";position:absolute;left:.2rem;top:.85rem;width:.45rem;height:.45rem;border-radius:50%;background:var(--accent)}
.links{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;margin:1rem 0 0}
footer{color:var(--muted);font-size:.9rem;margin-top:1.5rem;text-align:center}
footer a{display:inline-flex;align-items:center;gap:.45rem}
.logo{border-radius:4px}
@media(max-width:30rem){.items li{flex-wrap:wrap}.state{flex-basis:100%;text-align:left;padding-left:2.25rem}}
</style>`;

// The Startup API mark (a bolt on a rounded square), inline so the page loads nothing.
// prettier-ignore
const LOGO_SVG = '<svg class="logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="20" height="20" aria-hidden="true" focusable="false"><path fill="#898989" d="M1000 861.93c0 76.253-61.814 138.07-138.07 138.07H138.61C62.391 1000 .578 938.183.578 861.93v-723.3C.578 62.391 62.391.578 138.61.578h723.32c76.256 0 138.07 61.813 138.07 138.052V861.93z"/><path fill="#fff" d="M765.724 600.39l-236.831-15.265L760.039 1000 248.295 410.748l236.791 15.318L249.398.578 765.724 600.39z"/></svg>';

// The yellow bolt the power strip shows, next to the name in the title.
// prettier-ignore
const BOLT_SVG = '<svg class="bolt" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7 2v11h3v9l7-12h-4l4-8z"/></svg>';

/**
 * The page shown on every path while a required item is missing. It reads nothing from the request.
 *
 * It is the first thing a developer sees of a new deployment, so it says what Startup API is and
 * what is left to do, with a link from each item to the part of the documentation that covers it.
 * Every link is {@link DOCS_URL} plus a constant anchor.
 */
export function notConfiguredResponse(items: RequiredItem[]): Response {
  const done = items.filter((item) => item.ok).length;
  const rows = items.map(
    (item) =>
      safeHtml`<li class="${item.ok ? 'ok' : 'missing'}"><span class="mark" aria-hidden="true">${item.ok ? '✓' : '✗'}</span><span class="what"><b>${item.label}</b><code>${item.setting}</code><span>${item.purpose}</span></span><span class="state">${
        item.ok ? 'set' : safeHtml`<b>missing</b>`
      } <a href="${DOCS_URL + item.docs}" rel="noopener noreferrer">${item.ok ? 'Docs' : 'How to set it'}: ${item.docsTitle}</a></span></li>`,
  );
  const page = safeHtml`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>This site is not fully configured</title>
${rawHtml(PAGE_STYLE)}
</head>
<body>
<header><div>
<h1>${rawHtml(BOLT_SVG)}Welcome to Startup API</h1>
<p>Everything your web app needs on day zero: logins, accounts and teams. Runs on Cloudflare in front of your app.</p>
</div></header>
<main>
<section>
<h2>This site is not fully configured</h2>
<p class="progress">${done} of ${items.length} required settings are done. You'll see this page on every URL until the rest are set.</p>
<ul class="items">${rows}</ul>
<p>Add what's missing to your Wrangler config (use <code>wrangler secret put</code> for secrets) and deploy again. <a href="${DOCS_URL}required-settings" rel="noopener noreferrer">All required settings</a></p>
</section>
<section>
<h2>What you get</h2>
<ul class="features">
<li>Logins with Google, Twitch, Patreon and Bluesky (AT Protocol). Sessions are handled for you.</li>
<li>Accounts and teams with roles and invitations.</li>
<li>Access rules per path, plans and feature flags.</li>
<li>Account menu for your pages and an admin dashboard.</li>
<li>No changes to your app: it's a transparent proxy that tells your app who the user is.</li>
</ul>
<p class="links"><a href="${DOCS_URL}installation" rel="noopener noreferrer">Getting started</a><a href="${DOCS_URL}configuration-details" rel="noopener noreferrer">Configuration</a><a href="${DOCS_URL}setting-up-oauth" rel="noopener noreferrer">Login providers</a><a href="${DOCS_URL}readme" rel="noopener noreferrer">Docs</a></p>
</section>
<footer><a href="${PROJECT_URL}" rel="noopener noreferrer">${rawHtml(LOGO_SVG)}Startup API</a></footer>
</main>
</body>
</html>`;
  return new Response(String(page), {
    status: 500,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
