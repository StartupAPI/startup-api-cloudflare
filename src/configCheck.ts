import type { StartupAPIEnv } from './StartupAPIEnv';
import { rawHtml, safeHtml } from './safeHtml';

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
  ok: boolean;
}

export function checkRequiredConfiguration(env: StartupAPIEnv, hasOriginResolver: boolean): RequiredItem[] {
  const e = env as Partial<StartupAPIEnv>;
  return [
    {
      label: 'Origin',
      setting: 'ORIGIN_URL, an ORIGIN service binding, or the origin option',
      ok: hasOriginResolver || !!e.ORIGIN || !!e.ORIGIN_URL,
    },
    { label: 'Session secret', setting: 'SESSION_SECRET', ok: !!e.SESSION_SECRET },
    { label: 'User storage', setting: 'USER (Durable Object binding)', ok: !!e.USER },
    { label: 'Account storage', setting: 'ACCOUNT (Durable Object binding)', ok: !!e.ACCOUNT },
    { label: 'System storage', setting: 'SYSTEM (Durable Object binding)', ok: !!e.SYSTEM },
    { label: 'Login method storage', setting: 'CREDENTIAL (Durable Object binding)', ok: !!e.CREDENTIAL },
    { label: 'Pages', setting: 'ASSETS (assets binding)', ok: !!e.ASSETS },
    { label: 'Image storage', setting: 'IMAGE_STORAGE (R2 bucket binding)', ok: !!e.IMAGE_STORAGE },
  ];
}

// prettier-ignore
const PAGE_STYLE = '<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#222;background:#fff}h1{font-size:1.5rem}ul{list-style:none;padding:0}li{display:flex;gap:.5rem;padding:.4rem 0;border-bottom:1px solid #ddd}.what{flex:1}.mark{width:1rem;font-weight:bold}.ok .mark{color:#1a7f37}.missing .mark{color:#b42318}code{font-size:.9em}.state{color:#555}@media(prefers-color-scheme:dark){body{color:#e6e6e6;background:#1a1a1a}li{border-color:#444}.state{color:#aaa}}</style>';

const CONFIGURATION_DOCS = 'https://github.com/StartupAPI/startup-api-cloudflare#configuration-details';

/** The page shown on every path while a required item is missing. It reads nothing from the request. */
export function notConfiguredResponse(items: RequiredItem[]): Response {
  const rows = items.map(
    (item) =>
      safeHtml`<li class="${item.ok ? 'ok' : 'missing'}"><span class="mark" aria-hidden="true">${item.ok ? '✓' : '✗'}</span><span class="what">${item.label}: <code>${item.setting}</code></span><span class="state">${item.ok ? 'set' : 'missing'}</span></li>`,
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
<h1>This site is not fully configured</h1>
<p>Startup API needs every item below before it can serve this site. Set the missing ones in the Wrangler configuration (secrets with <code>wrangler secret put</code>) and deploy again.</p>
<ul>${rows}</ul>
<p><a href="${CONFIGURATION_DOCS}" rel="noopener noreferrer">Configuration details</a></p>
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
