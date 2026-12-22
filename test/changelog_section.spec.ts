import { describe, it, expect } from 'vitest';
// @ts-expect-error a plain .mjs script, shared with the publish workflow
import { changelogSection } from '../scripts/changelog-section.mjs';

const CHANGELOG = `# Changelog

Intro text.

## 0.13.13

### Upgrade notes

- **Everyone is logged out once.** Details.

\`\`\`sh
# not a heading
## 0.0.1
npx wrangler secret put TOKEN_ENCRYPTION_KEY
\`\`\`

### Security

- Tokens are encrypted.

## [v0.13.12] - 2026-12-22

- Invitations.

## 0.13.1

- Older.
`;

describe('changelogSection', () => {
  it('returns the body of the version, sub-headings and code blocks included', () => {
    const section = changelogSection(CHANGELOG, '0.13.13');
    expect(section.startsWith('### Upgrade notes')).toBe(true);
    expect(section).toContain('Everyone is logged out once');
    expect(section).toContain('## 0.0.1');
    expect(section.endsWith('- Tokens are encrypted.')).toBe(true);
    expect(section).not.toContain('Invitations');
  });

  it('accepts a v prefix, brackets and a date in the heading or the argument', () => {
    expect(changelogSection(CHANGELOG, '0.13.12')).toBe('- Invitations.');
    expect(changelogSection(CHANGELOG, 'v0.13.12')).toBe('- Invitations.');
  });

  it('matches the whole version, not a prefix of it', () => {
    expect(changelogSection(CHANGELOG, '0.13.1')).toBe('- Older.');
  });

  it('returns nothing for a version without a section, or an empty changelog', () => {
    expect(changelogSection(CHANGELOG, '9.9.9')).toBe('');
    expect(changelogSection(CHANGELOG, '0.0.1')).toBe('');
    expect(changelogSection('', '0.13.13')).toBe('');
  });
});
