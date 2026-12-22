/**
 * Prints the section of CHANGELOG.md for one version, for the GitHub Release of that version.
 *
 *   node scripts/changelog-section.mjs 0.13.13 [path/to/CHANGELOG.md]
 *
 * Prints nothing (and still exits 0) when there is no changelog or no section for the version: a
 * release without changelog notes is normal, and must not fail the publish workflow.
 */

/**
 * The body of the `## <version>` section of a changelog: everything under that heading, up to the next
 * heading of the same or a higher level. The heading may carry a `v` prefix, brackets and a date
 * (`## [v1.2.3] - 2026-01-01`). Returns '' when the version has no section.
 */
export function changelogSection(markdown, version) {
  const wanted = String(version).replace(/^v/, '');
  const lines = String(markdown).split(/\r?\n/);
  const body = [];
  let inside = false;
  let fence = null;
  for (const line of lines) {
    // A `#` inside a fenced code block is not a heading.
    const fenceMark = line.match(/^\s*(```|~~~)/)?.[1];
    if (fenceMark && (fence === null || fence === fenceMark)) fence = fence === null ? fenceMark : null;
    const heading = fence === null && !fenceMark ? line.match(/^(#{1,2})\s+(.*)$/) : null;
    if (heading) {
      if (inside) break;
      const title = heading[2].match(/^\[?v?(\d+\.\d+\.\d+[^\]\s]*)\]?/)?.[1];
      inside = heading[1] === '##' && title === wanted;
      continue;
    }
    if (inside) body.push(line);
  }
  return body.join('\n').trim();
}

// Run as a command, not when imported (the tests import the function).
if (typeof process !== 'undefined' && process.argv?.[1]?.endsWith('changelog-section.mjs')) {
  const { existsSync, readFileSync } = await import('node:fs');
  const [version, file = 'CHANGELOG.md'] = process.argv.slice(2);
  if (!version) {
    console.error('Usage: node scripts/changelog-section.mjs <version> [CHANGELOG.md]');
    process.exit(2);
  }
  const section = existsSync(file) ? changelogSection(readFileSync(file, 'utf8'), version) : '';
  if (section) console.log(section);
}
