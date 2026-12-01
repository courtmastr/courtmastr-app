// Spec 06 6c: the organization Staff tab. A club admin adds staff by email; someone without an account shows as a
// pending invite with the copy-link. When that person signs in with the email, the membership becomes active.
// Setup (a fresh club and its admin) goes through the local API; the journey goes through the SPA.
import { test, expect } from '@playwright/test';
import { api, devUser, signIn, uniqueStamp } from './support';
import { tokenFor } from '../utils/api-scenarios';

test.describe.configure({ mode: 'serial' });

test('org Staff tab: add by email, pending, sign in as that email, active', async ({ page, browser }) => {
  const stamp = uniqueStamp();
  const adminEmail = `staff-tab-admin-${stamp}@example.test`;
  const inviteeEmail = `staff-tab-invitee-${stamp}@example.test`;

  // A fresh club whose only member is its admin, so /org/profile opens on it.
  const owner = await devUser(adminEmail, 'Staff Tab Admin');
  const platform = await tokenFor('admin');
  const org = await api<{ id: string }>('POST', '/v1/orgs', platform, { name: `Staff Tab Club ${stamp}`, slug: `staff-tab-${stamp}` });
  await api('POST', `/v1/orgs/${org.id}/members`, platform, { userId: owner.userId, role: 'admin' }, [200, 201]);

  await signIn(page, adminEmail);
  await page.goto('/org/profile');
  await page.getByTestId('org-tab-staff').click();
  await expect(page.getByTestId('org-staff-table')).toBeVisible();

  // Add staff by email: nobody has that account yet, so it is saved as a pending invite.
  await page.getByTestId('org-staff-add').click();
  const dialog = page.getByRole('dialog').filter({ hasText: 'Add staff' });
  await dialog.getByLabel('Search User').fill(inviteeEmail);
  await dialog.getByLabel('Search User').press('Enter');
  await dialog.getByRole('button', { name: 'Add staff' }).click();
  await expect(page.getByText('Invite saved. Share the sign-in link with them.')).toBeVisible();
  const pending = page.getByTestId('org-invite-row').filter({ hasText: inviteeEmail });
  await expect(pending).toContainText('Pending');
  await expect(page.getByTestId('org-staff-copy-link')).toBeVisible();

  // The invitee signs in with that email in a separate browser: the invite turns into an active membership.
  const other = await browser.newContext();
  try {
    const inviteePage = await other.newPage();
    await signIn(inviteePage, inviteeEmail);
  } finally {
    await other.close();
  }

  await page.reload();
  await page.getByTestId('org-tab-staff').click();
  await expect(page.getByTestId('org-invite-row').filter({ hasText: inviteeEmail })).toHaveCount(0);
  const active = page.getByTestId('org-staff-row').filter({ hasText: inviteeEmail });
  await expect(active).toContainText('Active');
});
