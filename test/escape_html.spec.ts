import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { decode, escape as heEscape } from 'he';
// @ts-expect-error plain JavaScript on purpose: its text is compared with the copies in public/
import { escapeHtml, SafeMarkup, rawHtml, safeHtml } from './helpers/escapeHtml.canonical.js';
import { safeHtml as serverSafeHtml, rawHtml as serverRawHtml } from '../src/safeHtml';
const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The function exactly as written in the canonical file. */
const CANONICAL = squeeze(escapeHtml.toString());

/** The auto-escaping tag exactly as written in its canonical file: the class and the two functions. */
const CANONICAL_TAG: Record<string, string> = {
  'class SafeMarkup {': squeeze(SafeMarkup.toString()),
  'function rawHtml(': squeeze(rawHtml.toString()),
  'function safeHtml(': squeeze(safeHtml.toString()),
};

// The admin pages are rendered on the server and their script builds no markup, so they carry no copy.
const COPY_PATHS = ['/users/power-strip.js', '/users/profile.html', '/users/accounts.html'];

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

describe('safeHtml`` (browser side)', () => {
  const XSS = `<img src=x onerror="alert('1')">`;

  it('is the same text in every page that carries a copy', async () => {
    expect(CANONICAL_TAG['class SafeMarkup {']).toContain('class SafeMarkup {');
    expect(CANONICAL_TAG['function rawHtml(']).toContain('function rawHtml(markup)');
    expect(CANONICAL_TAG['function safeHtml(']).toContain('function safeHtml(strings, ...values)');
    for (const [file, source] of Object.entries(await shippedCopies())) {
      for (const [start, text] of Object.entries(CANONICAL_TAG)) {
        const copies = squeeze(source).split(start).length - 1;
        expect(copies, `${file} must define "${start}" exactly once`).toBe(1);
        expect(squeeze(source), `${file} has a different "${start}"`).toContain(text);
      }
      // Nothing else may make a SafeMarkup: the copies of rawHtml() and safeHtml`` are the only two places.
      expect(squeeze(source).split('new SafeMarkup(').length - 1, `${file} creates SafeMarkup outside the tag`).toBe(2);
    }
  });

  it('returns an object that turns into its markup when assigned to innerHTML', () => {
    const out = safeHtml`<b>bold</b>`;
    expect(out).toBeInstanceOf(SafeMarkup);
    expect(String(out)).toBe('<b>bold</b>');
    expect(`${out}`).toBe('<b>bold</b>');
    expect(String(safeHtml``)).toBe('');
  });

  it('escapes values in element text and in attributes', () => {
    expect(String(safeHtml`<td title="${XSS}">${XSS}</td>`)).toBe(`<td title="${escapeHtml(XSS)}">${escapeHtml(XSS)}</td>`);
    expect(String(safeHtml`<a title='${`' onfocus='alert(1)`}'>x</a>`)).toBe(`<a title='&#39; onfocus=&#39;alert(1)'>x</a>`);
    expect(String(safeHtml`${'a'}-${'<'}-${'c'}`)).toBe('a-&#60;-c');
  });

  it('leaves no markup-significant character from a value in the output, for every payload', () => {
    for (const payload of PAYLOADS) {
      const out = String(safeHtml`<p title="${payload}">${payload}</p>`);
      expect(out, payload).toBe(`<p title="${escapeHtml(payload)}">${escapeHtml(payload)}</p>`);
      const inner = out.slice('<p title="'.length, -'</p>'.length).replace('">', '');
      expect(inner, payload).not.toMatch(/[<>"'`]/);
      // The browser reads back exactly what was put in.
      expect(decode(escapeHtml(payload)), payload).toBe(payload);
    }
  });

  it('inserts nested templates as markup, without escaping them twice', () => {
    const badge = safeHtml`<span class="badge">${XSS}</span>`;
    const out = String(safeHtml`<div>${badge}</div>`);
    expect(out).toBe(`<div><span class="badge">${escapeHtml(XSS)}</span></div>`);
    expect(out).not.toContain('&#38;#');
    // Three levels deep, still escaped exactly once.
    expect(String(safeHtml`${safeHtml`${safeHtml`${'&'}`}`}`)).toBe('&#38;');
  });

  it('escapes a string that only looks like the result of a template', () => {
    expect(String(safeHtml`${String(safeHtml`<b>x</b>`)}`)).toBe('&#60;b&#62;x&#60;/b&#62;');
    // Data parsed from JSON can never pass for markup.
    expect(String(safeHtml`${JSON.parse('{"markup":"<b>x</b>"}')}`)).toBe('[object Object]');
    expect(String(safeHtml`${{ markup: '<b>', toString: () => '<i>' }}`)).toBe('&#60;i&#62;');
  });

  it('renders arrays item by item, with no separator', () => {
    const rows = ['a', '<b>', 'c'].map((name) => safeHtml`<li>${name}</li>`);
    expect(String(safeHtml`<ul>${rows}</ul>`)).toBe('<ul><li>a</li><li>&#60;b&#62;</li><li>c</li></ul>');
    expect(String(safeHtml`${['<', safeHtml`<br>`, null, ['>', false, 0]]}`)).toBe('&#60;<br>&#62;0');
    expect(String(safeHtml`<ul>${[]}</ul>`)).toBe('<ul></ul>');
  });

  it('renders null, undefined and false as nothing, and other values as text', () => {
    expect(String(safeHtml`[${null}][${undefined}][${false}]`)).toBe('[][][]');
    expect(String(safeHtml`[${0}][${''}][${true}][${1.5}]`)).toBe('[0][][true][1.5]');
    const isCurrent = false;
    expect(String(safeHtml`<i>${isCurrent && safeHtml`<b>current</b>`}</i>`)).toBe('<i></i>');
    expect(String(safeHtml`<i>${isCurrent ? safeHtml`<b>current</b>` : ''}</i>`)).toBe('<i></i>');
  });

  it('builds conditional attributes from nested templates', () => {
    const locked = (title: string | null) => safeHtml`<button ${title ? safeHtml`disabled title="${title}"` : ''}>Remove</button>`;
    expect(String(locked(null))).toBe('<button >Remove</button>');
    expect(String(locked(`"><script>`))).toBe('<button disabled title="&#34;&#62;&#60;script&#62;">Remove</button>');
    // The same fragment as a plain string is escaped, so it shows up broken instead of becoming markup.
    expect(String(safeHtml`<button ${'disabled title="x"'}>`)).toBe('<button disabled title=&#34;x&#34;>');
  });

  it('rawHtml() inserts constant markup as is', () => {
    const ICON = '<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>';
    expect(rawHtml(ICON)).toBeInstanceOf(SafeMarkup);
    expect(String(rawHtml(ICON))).toBe(ICON);
    expect(String(safeHtml`<span>${rawHtml(ICON)}</span>${ICON}`)).toBe(`<span>${ICON}</span>${escapeHtml(ICON)}`);
  });
});

describe('safeHtml`` (server side, src/safeHtml.ts)', () => {
  it('escapes with he, so server-rendered pages keep their entity spelling', () => {
    expect(String(serverSafeHtml`<p title="${`&<>"'\``}">x</p>`)).toBe(`<p title="${heEscape(`&<>"'\``)}">x</p>`);
    expect(String(serverSafeHtml`${'<b>'}`)).toBe('&lt;b&gt;');
  });

  it('gives the same result as the browser tag once entities are decoded, for every payload', () => {
    for (const payload of PAYLOADS) {
      const server = String(serverSafeHtml`<p title="${payload}">${payload}</p>`);
      const browser = String(safeHtml`<p title="${payload}">${payload}</p>`);
      expect(server, payload).toBe(`<p title="${heEscape(payload)}">${heEscape(payload)}</p>`);
      expect(decode(server), payload).toBe(decode(browser));
    }
  });

  it('follows the same rules for nesting, arrays, falsy values and rawHtml()', () => {
    const cases = <T>(tag: (strings: TemplateStringsArray, ...values: any[]) => T, raw: (markup: string) => T) => [
      tag`<div>${tag`<b>${'<'}</b>`}</div>`,
      tag`${['<', tag`<br>`, null, ['>', false, 0]]}`,
      tag`[${null}][${undefined}][${false}][${0}][${''}]`,
      tag`<button ${tag`disabled title="${'"'}"`}>`,
      tag`${raw('<svg/>')}${'<svg/>'}`,
      tag`${String(tag`<b>x</b>`)}`,
    ];
    const server = cases(serverSafeHtml, serverRawHtml).map((out) => decode(String(out)));
    const browser = cases(safeHtml, rawHtml).map((out) => decode(String(out)));
    expect(server).toEqual(browser);
    expect(String(serverSafeHtml`${serverSafeHtml`${serverSafeHtml`${'&'}`}`}`)).toBe('&amp;');
    expect(String(serverSafeHtml`${String(serverSafeHtml`<b>x</b>`)}`)).toBe('&lt;b&gt;x&lt;/b&gt;');
  });
});
