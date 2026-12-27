import { test, expect } from '@playwright/test';
import { ORIGIN } from './harness';
import { mountAdmin } from './adminHarness';

// The user and account pages of the admin dashboard, laid out like the PHP StartupAPI admin's user.php
// and account.php. The dashboard lists only link to them; every action lives on the page.

test('the dashboard lists link to the user and account pages, with no row actions', async ({ page }) => {
  await mountAdmin(page);
  await expect(page.locator('#users-table tr')).toHaveCount(2);
  await expect(page.locator('#users-table button, #accounts-table button')).toHaveCount(0);
  await expect(page.locator('#users-table a', { hasText: 'Jane Doe' })).toHaveAttribute('href', '/users/admin/users/user-1111');
  // Names are escaped, not rendered as markup.
  await expect(page.locator('#users-table a', { hasText: 'Bob <i>' })).toBeVisible();
  await page.locator('#accounts-table a', { hasText: 'Acme' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/users/admin/accounts/acct-2222`);
  await expect(page.locator('#account-title')).toContainText('Account: Acme');
});

test('a user page shows the profile, credentials and accounts', async ({ page }) => {
  await mountAdmin(page, { path: 'users/user-3333' });
  await expect(page.locator('#list-view')).toBeHidden();
  await expect(page.locator('#user-title')).toContainText('Bob <i>');
  await expect(page.locator('#user-title')).toContainText('(ID: user-3333)');
  await expect(page.locator('#user-title .label-admin')).toHaveText('system admin');
  await expect(page.locator('#user-email a')).toHaveAttribute('href', 'mailto:bob@example.test');
  await expect(page.locator('#user-registered')).toContainText('1 day ago');
  await expect(page.locator('#user-provider')).toContainText('patreon');
  await expect(page.locator('#user-credentials')).toContainText('patreon: bob@example.test');
  await expect(page.locator('#edit-user-name')).toHaveValue('Bob <i>');

  const row = page.locator('#user-accounts-table tr');
  await expect(row).toHaveCount(1);
  await expect(row.locator('a')).toHaveAttribute('href', '/users/admin/accounts/acct-2222');
  await expect(row).toContainText('user');
  await expect(row).toContainText('current');
  await expect(row.locator('.label-plan')).toHaveText('Pro');
  await expect(page).toHaveTitle('Bob <i> – Admin');
});

test('a user page saves the profile, removes a membership and impersonates', async ({ page }) => {
  const { calls } = await mountAdmin(page, { path: 'users/user-1111' });
  await page.locator('#edit-user-name').fill('Jane Q. Doe');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#toast')).toHaveText('User updated');
  expect(calls).toContain('PUT users/user-1111 {"name":"Jane Q. Doe","email":"jane@example.test"}');

  await page.locator('#user-accounts-table').getByRole('button', { name: 'Remove' }).click();
  await expect(page.locator('#user-accounts-table')).toContainText('Not a member of any account');
  expect(calls).toContain('DELETE accounts/acct-2222/members/user-1111');

  await page.getByRole('button', { name: 'Impersonate' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/`);
  expect(calls).toContain('POST impersonate {"user_id":"user-1111"}');
});

test('deleting a user goes back to the dashboard', async ({ page }) => {
  const { calls } = await mountAdmin(page, { path: 'users/user-1111' });
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/users/admin/`);
  expect(calls).toContain('DELETE users/user-1111');
});

test('an account page shows its plan and users, and no status', async ({ page }) => {
  await mountAdmin(page, { path: 'accounts/acct-2222' });
  await expect(page.locator('#account-title')).toContainText('(ID: acct-2222)');
  await expect(page.locator('#account-plan .label-plan')).toHaveText('Pro');
  await expect(page.locator('#account-view')).not.toContainText('Status');
  await expect(page.locator('#edit-account-status')).toHaveCount(0);
  await expect(page.locator('#account-created')).toContainText('10 days ago');
  await expect(page.locator('#edit-account-name')).toHaveValue('Acme');
  await expect(page.locator('#edit-account-plan')).toHaveValue('pro');

  const rows = page.locator('#account-members-table tr');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator('a')).toHaveAttribute('href', '/users/admin/users/user-1111');
  await expect(rows.nth(0)).toContainText('admin');
  await expect(rows.nth(0).getByRole('button', { name: 'Make user' })).toBeVisible();
  await expect(rows.nth(1).getByRole('button', { name: 'Make admin' })).toBeVisible();
  // The add-a-user picker lists the users.
  await expect(page.locator('#add-member-user option')).toHaveCount(3);
});

test('an account page edits the account and its users', async ({ page }) => {
  const { calls } = await mountAdmin(page, { path: 'accounts/acct-2222' });
  await page.locator('#edit-account-name').fill('Acme Inc');
  await page.locator('#account-view').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#toast')).toHaveText('Account updated');
  expect(calls).toContain('PUT accounts/acct-2222 {"name":"Acme Inc","plan":"pro"}');

  const bob = page.locator('#account-members-table tr').filter({ hasText: 'Bob <i>' });
  await bob.getByRole('button', { name: 'Make admin' }).click();
  await expect(bob.getByRole('button', { name: 'Make user' })).toBeVisible();
  expect(calls).toContain('PATCH accounts/acct-2222/members/user-3333 {"role":1}');

  await bob.getByRole('button', { name: 'Remove' }).click();
  await expect(page.locator('#account-members-table tr')).toHaveCount(1);
  expect(calls).toContain('DELETE accounts/acct-2222/members/user-3333');

  await page.locator('#add-member-user').selectOption('user-3333');
  await page.getByRole('button', { name: 'Add' }).click();
  await expect(page.locator('#account-members-table tr')).toHaveCount(2);
  expect(calls).toContain('POST accounts/acct-2222/members {"user_id":"user-3333","role":0}');

  await page.locator('#account-view').getByRole('button', { name: 'Delete' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/users/admin/`);
  expect(calls).toContain('DELETE accounts/acct-2222');
});

test('creating an account opens its page', async ({ page }) => {
  const { calls } = await mountAdmin(page);
  await expect(page.locator('#create-account-modal')).toBeHidden();
  await page.getByRole('button', { name: 'Create Account' }).click();
  await page.locator('#create-account-name').fill('New Co');
  await page.locator('#create-account-owner').selectOption('user-1111');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(`${ORIGIN}/users/admin/accounts/acct-2222`);
  expect(calls).toContain('POST accounts {"name":"New Co","ownerId":"user-1111","plan":"free"}');
});

test('the create dialog needs a name and can be cancelled', async ({ page }) => {
  const { calls } = await mountAdmin(page);
  await page.getByRole('button', { name: 'Create Account' }).click();
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.locator('#create-account-modal')).toBeVisible();
  expect(calls).toEqual([]);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('#create-account-modal')).toBeHidden();
});

test('the pages arrive complete: they work the same with scripts off, and ask the API for nothing', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await mountAdmin(page, { path: 'accounts/acct-2222' });
  await expect(page.locator('#account-title')).toContainText('Account: Acme');
  await expect(page.locator('#account-members-table tr')).toHaveCount(2);
  await expect(page.locator('#account-members-table')).toContainText('Bob <i>');
  await page.locator('.back-link').click();
  await expect(page.locator('#users-table tr')).toHaveCount(2);
  await expect(page.locator('#features-table tr')).toHaveCount(5);
  await context.close();
});

test('nothing on the pages is blocked by their Content-Security-Policy, and no inline script exists to block', async ({ page }) => {
  const { violations } = await mountAdmin(page);
  await page.locator('#users-table a', { hasText: 'Jane Doe' }).click();
  await expect(page.locator('#user-title')).toContainText('Jane Doe');
  await page.locator('#user-accounts-table a').click();
  await expect(page.locator('#account-title')).toContainText('Acme');
  expect(violations).toEqual([]);
  expect(await page.locator('script:not([src])').count()).toBe(0);
  // An inline handler, were one ever written, would not run.
  const ran = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.setAttribute('onclick', 'window.__inlineRan = true');
    document.body.append(probe);
    probe.click();
    return (window as unknown as { __inlineRan?: boolean }).__inlineRan === true;
  });
  expect(ran).toBe(false);
});

test('a failed change says so and leaves the page as it was', async ({ page }) => {
  await mountAdmin(page, { path: 'users/user-1111' });
  await page.route('**/users/admin/api/users/user-1111', (route) => route.fulfill({ status: 400, body: 'no' }));
  await page.locator('#edit-user-name').fill('Nope');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#toast')).toHaveText('Update failed');
  await expect(page.locator('#edit-user-name')).toHaveValue('Nope');
});

test('an unknown user says so', async ({ page }) => {
  await mountAdmin(page, { path: 'users/nobody' });
  await expect(page.locator('#user-title')).toHaveText('User not found');
});

test('an unknown account says so', async ({ page }) => {
  await mountAdmin(page, { path: 'accounts/nothing' });
  await expect(page.locator('#account-title')).toHaveText('Account not found');
});

test('with few users a picker lists them all and asks the API for nothing', async ({ page }) => {
  const { reads } = await mountAdmin(page, { path: 'accounts/acct-2222' });
  const picker = page.locator('[data-user-picker]');
  await expect(picker.locator('option')).toHaveCount(3);
  await expect(picker.locator('[data-picker-status]')).toBeHidden();
  await expect(picker.locator('[data-picker-more]')).toBeHidden();
  expect(reads).toEqual([]);
});

test('a picker finds a user who is not among the newest, by search, and adds them', async ({ page }) => {
  const { calls, reads, violations } = await mountAdmin(page, { path: 'accounts/acct-2222', manyUsers: true });
  const picker = page.locator('[data-user-picker]');
  const select = page.locator('#add-member-user');
  // The page arrived with the newest 50 and says there are more.
  await expect(select.locator('option')).toHaveCount(51);
  await expect(picker.locator('[data-picker-status]')).toHaveText('The 50 newest users. Search to find others.');
  await expect(select.locator('option[value="user-more-77"]')).toHaveCount(0);
  expect(reads).toEqual([]);

  await page.locator('#add-member-user-search').fill('needle');
  await expect(select.locator('option')).toHaveCount(2);
  await expect(picker.locator('[data-picker-status]')).toHaveText('1 match.');
  // The name is text, never markup.
  await expect(select.locator('option[value="user-more-77"]')).toHaveText('Zed <b>Needle</b> (crowd77@example.test)');
  await expect(select.locator('b')).toHaveCount(0);

  // Enter in the search box searches; it does not send the form.
  await page.locator('#add-member-user-search').press('Enter');
  expect(calls).toEqual([]);

  await select.selectOption('user-more-77');
  await page.getByRole('button', { name: 'Add' }).click();
  await expect(page.locator('#toast')).toHaveText('User added');
  expect(calls).toContain('POST accounts/acct-2222/members {"user_id":"user-more-77","role":0}');
  expect(violations).toEqual([]);
});

test('a picker loads the rest of a long list a part at a time, and keeps the choice made', async ({ page }) => {
  const { reads } = await mountAdmin(page, { path: 'accounts/acct-2222', manyUsers: true });
  const picker = page.locator('[data-user-picker]');
  const select = page.locator('#add-member-user');
  await select.selectOption('user-3333');
  const more = picker.getByRole('button', { name: 'Load more' });
  await more.click();
  await expect(select.locator('option')).toHaveCount(101);
  await more.click();
  await expect(select.locator('option')).toHaveCount(123);
  await expect(more).toBeHidden();
  await expect(select).toHaveValue('user-3333');
  expect(reads).toEqual(['GET users?offset=50&limit=50', 'GET users?offset=100&limit=50']);

  // A search that matches many shows the first part and offers the rest; nobody is listed twice.
  await page.locator('#add-member-user-search').fill('crowd');
  await expect(picker.locator('[data-picker-status]')).toHaveText('The first 50 matches. Search further or load more.');
  await expect(select.locator('option')).toHaveCount(52); // the empty choice, the pick, and 50 matches
  await expect(select).toHaveValue('user-3333');
  await page.locator('#add-member-user-search').fill('nobody-at-all');
  await expect(picker.locator('[data-picker-status]')).toHaveText('No users match.');
  await expect(select.locator('option')).toHaveCount(2);
});

test('the owner picker in the create dialog searches too', async ({ page }) => {
  const { calls } = await mountAdmin(page, { manyUsers: true });
  await page.getByRole('button', { name: 'Create Account' }).click();
  await page.locator('#create-account-name').fill('Found Owner Co');
  await page.locator('#create-account-owner-search').fill('needle');
  await expect(page.locator('#create-account-owner option')).toHaveCount(2);
  await page.locator('#create-account-owner').selectOption('user-more-77');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(`${ORIGIN}/users/admin/accounts/acct-2222`);
  expect(calls).toContain('POST accounts {"name":"Found Owner Co","ownerId":"user-more-77","plan":"free"}');
});

test('an account on a plan that is no longer configured cannot be saved until a plan is picked', async ({ page }) => {
  const { calls } = await mountAdmin(page, { path: 'accounts/acct-2222', accountPlan: 'retired' });
  const plan = page.locator('#edit-account-plan');
  await expect(plan).toHaveValue('');
  await expect(plan.locator('option:checked')).toHaveText('Pick a plan ("retired" is not configured)');
  await page.locator('#edit-account-name').fill('Renamed');
  await page.locator('#account-view').getByRole('button', { name: 'Save' }).click();
  // The browser holds the form back: nothing was sent, and no plan was chosen for the admin.
  expect(calls).toEqual([]);
  expect(await plan.evaluate((el: HTMLSelectElement) => el.validity.valueMissing)).toBe(true);

  await plan.selectOption('free');
  await page.locator('#account-view').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#toast')).toHaveText('Account updated');
  expect(calls).toEqual(['PUT accounts/acct-2222 {"name":"Renamed","plan":"free"}']);
});
