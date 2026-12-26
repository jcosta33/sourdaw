import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('Live Rig snapshot indicators follow its controls and preset reload', async ({ page }) => {
    test.setTimeout(120_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record or import' }).click();
    await page.getByLabel('Add device').click();
    await page.getByRole('menuitem', { name: /Grinder/i }).click();
    await expect(page.getByRole('button', { name: 'Bypass Grinder' })).toBeVisible();
    await page
        .getByRole('complementary', { name: 'Inspector panel', exact: true })
        .getByText('Grinder', { exact: true })
        .click();
    await expect(page.getByRole('button', { name: 'Close Grinder' })).toBeVisible();

    const controls = page.getByRole('region', { name: 'Grinder controls' });
    const sections = controls.getByRole('group', { name: 'Grinder sections' });
    await controls.getByLabel('Search Grinder presets').fill('Live Rig');
    const card = controls.locator('aside button.grinder-window').filter({ hasText: 'Live Rig' });
    await expect(card).toBeVisible();
    await card.click();
    const gain = controls.getByRole('slider', { name: 'Gain', exact: true });
    const snapshots = controls.getByText('Snapshots', { exact: true }).locator('..');
    const clean = snapshots.getByRole('button', { name: 'Clean', exact: true });
    const drive = snapshots.getByRole('button', { name: 'Drive', exact: true });
    await expect(gain).toHaveAttribute('aria-valuenow', '6');
    await expect(clean).toBeVisible();
    await expect(drive).toBeVisible();
    await expect(clean).toHaveAttribute('aria-pressed', 'false');
    await expect(drive).toHaveAttribute('aria-pressed', 'false');

    await clean.focus();
    await clean.press('Tab');
    await expect(drive).toBeFocused();
    await drive.press('Enter');
    await expect(gain).toHaveAttribute('aria-valuenow', '7');
    await expect(drive).toHaveAttribute('aria-pressed', 'true');
    await expect(clean).toHaveAttribute('aria-pressed', 'false');
    await sections.getByRole('button', { name: 'Pedals', exact: true }).click();
    await expect(controls.getByRole('button', { name: '2 Overdrive', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true'
    );
    await controls.getByRole('button', { name: '2 Overdrive', exact: true }).click();
    await sections.getByRole('button', { name: 'Presets', exact: true }).click();
    await expect(gain).toHaveAttribute('aria-valuenow', '7');
    await expect(clean).toHaveAttribute('aria-pressed', 'false');
    await expect(drive).toHaveAttribute('aria-pressed', 'false');
    await drive.click();
    await expect(drive).toHaveAttribute('aria-pressed', 'true');
    await clean.focus();
    await clean.press('Enter');
    await expect(gain).toHaveAttribute('aria-valuenow', '3');
    await expect(clean).toHaveAttribute('aria-pressed', 'true');
    await sections.getByRole('button', { name: 'Pedals', exact: true }).click();
    await expect(controls.getByRole('button', { name: '2 Overdrive', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false'
    );
    await sections.getByRole('button', { name: 'Presets', exact: true }).click();
    await card.click();
    await expect(gain).toHaveAttribute('aria-valuenow', '6');
    await expect(clean).toHaveAttribute('aria-pressed', 'false');
    await expect(drive).toHaveAttribute('aria-pressed', 'false');
});
