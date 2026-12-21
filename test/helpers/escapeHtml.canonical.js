// The one approved text of the browser-side escapeHtml(). The pages and the power strip are static
// files that cannot share a module, so each carries a copy; test/escape_html.spec.ts checks that every
// copy is this text, character for character, and runs this text against the escaping test vectors.
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}
