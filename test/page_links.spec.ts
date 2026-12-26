import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';

// Pages are linked by their extensionless addresses (/users/profile, /users/accounts); the .html files
// are still served, but links shouldn't point at them.
describe('links between the users pages', () => {
  for (const path of ['/users/power-strip.js', '/users/profile.html', '/users/accounts.html']) {
    it(`${path} links to /users/accounts and /users/profile without .html`, async () => {
      const text = await (await env.ASSETS.fetch(`http://example.com${path}`)).text();
      expect(text).not.toMatch(/(accounts|profile)\.html/);
    });
  }
});
