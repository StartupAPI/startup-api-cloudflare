import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { decode, escape as heEscape } from 'he';
// @ts-expect-error plain JavaScript on purpose: its text is compared with the copies in public/
import { escapeHtml } from './helpers/escapeHtml.canonical.js';
const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The function exactly as written in the canonical file. */
const CANONICAL = squeeze(escapeHtml.toString());

const COPY_PATHS = ['/users/power-strip.js', '/users/profile.html', '/users/accounts.html', '/users/admin/index.html'];

/** The static files as shipped, read through the assets binding. */
async function shippedCopies(): Promise<Record<string, string>> {
  const copies: Record<string, string> = {};
  for (const path of COPY_PATHS) {
    let res = await env.ASSETS.fetch(`http://example.com${path}`);
    const location = res.headers.get('Location');
    if (res.status >= 300 && res.status < 400 && location) res = await env.ASSETS.fetch(new URL(location, 'http://example.com'));
    expect(res.status, path).toBe(200);
    copies[`public${path}`] = await res.text();
  }
  return copies;
}

// Payloads for the two contexts the function is meant for (element text and quoted attribute values),
// taken from the OWASP XSS Prevention and XSS Filter Evasion cheat sheets.
const PAYLOADS = [
  `<script>alert(1)</script>`,
  `<img src=x onerror=alert(1)>`,
  `"><script>alert(1)</script>`,
  `'><script>alert(1)</script>`,
  `" onmouseover="alert(1)`,
  `' onfocus='alert(1)' autofocus='`,
  '` onload=`alert(1)',
  `</title><svg/onload=alert(1)>`,
  `</textarea><script>alert(1)</script>`,
  `<a href="javascript:alert(1)">x</a>`,
  `<iframe srcdoc="<script>alert(1)</script>">`,
  `<math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>`,
  `<!--<img src="--><img src=x onerror=alert(1)//">`,
  `&lt;script&gt;alert(1)&lt;/script&gt;`,
  `&#60;script&#62;`,
  `&quot; onerror=&quot;alert(1)`,
  `<ScRiPt>alert(1)</sCrIpT>`,
  `<scr\u0000ipt>alert(1)</script>`,
  `\u003cscript\u003e`,
  `<\uFF1Cscript\uFF1E>`,
  `Tom & Jerry's "show" <live>`,
  `💥 <b>bold</b> \uD83D`,
];

describe('escapeHtml (browser side)', () => {
  it('is the same text in every page that carries a copy', async () => {
    expect(CANONICAL).toContain('function escapeHtml(value)');
    for (const [file, source] of Object.entries(await shippedCopies())) {
      const copies = squeeze(source).split('function escapeHtml(').length - 1;
      expect(copies, `${file} must define escapeHtml exactly once`).toBe(1);
      expect(squeeze(source), `${file} has a different escapeHtml`).toContain(CANONICAL);
    }
  });

  it('escapes the five characters OWASP requires, and the backtick', () => {
    expect(escapeHtml(`&<>"'\``)).toBe('&#38;&#60;&#62;&#34;&#39;&#96;');
  });

  it('escapes exactly the characters the he library escapes', () => {
    for (let code = 0; code < 0x250; code++) {
      const c = String.fromCharCode(code);
      expect(escapeHtml(c) !== c, `U+${code.toString(16)}`).toBe(heEscape(c) !== c);
    }
  });

  it('leaves no markup-significant character in the output, for every payload', () => {
    for (const payload of PAYLOADS) {
      const out = escapeHtml(payload);
      expect(out, payload).not.toMatch(/[<>"'`]/);
      // Every ampersand left in the output starts one of our own numeric references.
      expect(out.replace(/&#\d+;/g, ''), payload).not.toContain('&');
    }
  });

  it('round-trips: decoding the output gives back the input, as it does for he.escape', () => {
    for (const payload of PAYLOADS) {
      expect(decode(escapeHtml(payload)), payload).toBe(payload);
      expect(decode(escapeHtml(payload)), payload).toBe(decode(heEscape(payload)));
    }
  });

  it('does not double-decode: already-escaped text stays text', () => {
    expect(escapeHtml('&lt;b&gt;')).toBe('&#38;lt;b&#38;gt;');
  });

  it('turns null and undefined into an empty string and stringifies other values', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(0)).toBe('0');
    expect(escapeHtml(false)).toBe('false');
    expect(escapeHtml({ toString: () => '<b>' })).toBe('&#60;b&#62;');
  });
});

describe('pages never paste values into inline JavaScript', () => {
  it('has no ${...} inside an on* handler attribute', async () => {
    for (const [file, source] of Object.entries(await shippedCopies())) {
      const handlers = source.match(/\son[a-z]+="[^"]*"/g) ?? [];
      for (const handler of handlers) {
        expect(handler, `${file}: pass values through data-* attributes instead`).not.toContain('${');
      }
    }
  });
});
