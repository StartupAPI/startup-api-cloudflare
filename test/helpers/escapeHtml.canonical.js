// The one approved text of the browser-side escapeHtml() and of the safeHtml`` tag built on it. The
// pages and the power strip are static files that cannot share a module, so each carries a copy;
// test/escape_html.spec.ts checks that every copy is this text, character for character, and runs
// this text against the escaping test vectors.
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}

// The auto-escaping template tag: the way pages and the power strip build markup. Every ${value} in a
// safeHtml`` template is escaped with escapeHtml() unless it is itself the result of safeHtml`` or
// rawHtml(), so a forgotten escape cannot happen. Arrays are rendered item by item; null, undefined
// and false render as nothing. rawHtml() is the escape hatch, for constant markup only.
// The tag is not called `html` on purpose: Prettier rewrites the contents of templates tagged `html`.
export class SafeMarkup {
  constructor(markup) {
    this.markup = String(markup);
  }
  toString() {
    return this.markup;
  }
}

export function rawHtml(markup) {
  return new SafeMarkup(markup);
}

export function safeHtml(strings, ...values) {
  const render = (value) => {
    if (value instanceof SafeMarkup) return value.markup;
    if (Array.isArray(value)) return value.map(render).join('');
    if (value === null || value === undefined || value === false) return '';
    return escapeHtml(value);
  };
  return new SafeMarkup(strings.reduce((out, part, i) => out + render(values[i - 1]) + part));
}
