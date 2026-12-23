import { escape } from 'he';

/**
 * Markup that is already safe to send as HTML. Only `safeHtml` and `rawHtml` make one, so a value of this
 * type has either been escaped or is constant markup written in the source.
 */
export class SafeMarkup {
  constructor(readonly markup: string) {}

  toString(): string {
    return this.markup;
  }
}

/** What an `safeHtml` template accepts in `${...}`. `true` is left out on purpose: it would print "true". */
export type HtmlValue = SafeMarkup | string | number | false | null | undefined | HtmlValue[];

/**
 * The escape hatch: wrap constant markup (an icon, a fixed snippet) so `safeHtml` inserts it as is.
 * Never pass anything that contains a user-, account- or provider-controlled value; ESLint only
 * accepts a literal or an UPPER_CASE constant here.
 */
export function rawHtml(markup: string): SafeMarkup {
  return new SafeMarkup(markup);
}

function render(value: HtmlValue): string {
  if (value instanceof SafeMarkup) return value.markup;
  if (Array.isArray(value)) return value.map(render).join('');
  if (value === null || value === undefined || value === false) return '';
  return escape(String(value));
}

/**
 * Auto-escaping template tag: the way server code builds markup. Every `${value}` is HTML-escaped
 * (with `he`) unless it is itself the result of `safeHtml` or `rawHtml`; arrays are rendered item by item
 * and joined; `null`, `undefined` and `false` render as nothing. The browser files carry the same tag
 * (`test/helpers/escapeHtml.canonical.js`).
 *
 * Escaping is only correct for element text and quoted attribute values: see "Output and XSS" in
 * AGENTS.md for URLs, inline JavaScript and CSS.
 *
 * The tag is not called `html` on purpose: Prettier rewrites the contents of templates tagged `html`
 * (it moves whitespace and reprints tags), which would change the markup the pages send.
 */
export function safeHtml(strings: TemplateStringsArray, ...values: HtmlValue[]): SafeMarkup {
  return new SafeMarkup(strings.reduce((out, part, i) => out + render(values[i - 1]) + part));
}
