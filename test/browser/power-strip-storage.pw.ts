import { test, expect, type Page } from '@playwright/test';
import { CACHE_KEY, mount, ready } from './harness';

// What the power strip keeps in localStorage about the last visitor (name, picture, provider) is
// gone as soon as that person is logged out: by the strip in either variant, by the server's own
// logout page, or because the session ended. The next person at this browser is never shown it.

const FULL = '<power-strip providers="patreon"></power-strip>';
const COMPACT = '<power-strip variant="compact" providers="patreon"></power-strip>';
const REMEMBERED = { state: 'signed-in', name: 'Jane Doe', picture: '/users/me/avatar', provider: 'patreon' };

const cache = (page: Page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null'), CACHE_KEY);
const rawCache = (page: Page) => page.evaluate((key) => localStorage.getItem(key) ?? '', CACHE_KEY);

test('full variant: Log out forgets the remembered profile', async ({ page }) => {
  // Seeded once: the logout navigates, and a seed on every load would put the profile back.
  await page.addInitScript(
    ([key, value]) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem(key, value);
    },
    [CACHE_KEY, JSON.stringify(REMEMBERED)],
  );
  await mount(page, { element: FULL });
  const trigger = page.locator('power-strip .logout-btn');
  await expect(trigger).toBeVisible();
  expect((await cache(page)).name).toBe('Jane Doe');
  const logout = page.waitForRequest((r) => r.url().includes('/users/logout'));
  await trigger.click();
  expect((await logout).method()).toBe('POST');
  expect(await cache(page)).toEqual({ state: 'signed-out' });
  expect(await rawCache(page)).not.toContain('Jane');
});

for (const [variant, element] of [
  ['full', FULL],
  ['compact', COMPACT],
] as const) {
  test(`${variant} variant: a session that ended (401) forgets the remembered profile`, async ({ page }) => {
    await mount(page, { element, me: null, cache: REMEMBERED });
    await expect.poll(() => cache(page)).toEqual({ state: 'signed-out' });
    expect(await rawCache(page)).not.toContain('Jane');
  });

  test(`${variant} variant: a server error forgets nothing`, async ({ page }) => {
    const { requests } = await mount(page, { element, me: 500, cache: REMEMBERED });
    await expect.poll(() => requests.includes('/users/api/me')).toBe(true);
    await page.waitForTimeout(200);
    expect(await cache(page)).toEqual(REMEMBERED);
  });
}

test('compact variant: a signed-out hint from the server forgets the profile before any request answers', async ({ page }) => {
  const { release } = await mount(page, {
    element: '<power-strip variant="compact" providers="patreon" auth-state="signed-out"></power-strip>',
    me: null,
    holdMe: true,
    cache: REMEMBERED,
  });
  // /users/api/me has not answered yet.
  await expect.poll(() => cache(page)).toEqual({ state: 'signed-out' });
  await expect(page.locator('power-strip [part~="avatar-button"]')).toHaveCount(0);
  release();
  await ready(page);
  expect(await cache(page)).toEqual({ state: 'signed-out' });
});

test('compact variant: a signed-in hint keeps the remembered profile', async ({ page }) => {
  await mount(page, {
    element: '<power-strip variant="compact" providers="patreon" auth-state="signed-in"></power-strip>',
    cache: REMEMBERED,
  });
  await ready(page);
  expect((await cache(page)).name).toBe('Jane Doe');
});
