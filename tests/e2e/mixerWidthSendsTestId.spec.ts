import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_from_template, setupWorkspace } from './e2eUtils';

async function openMixer(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'Mixer: toggle bottom dock', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Mixer panel', exact: true })).toBeVisible();
}

async function showSends(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'Mixer options', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Sends', exact: true }).click();
    await page.keyboard.press('Escape');
}

test.describe('Mixer channel width and sends', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: 'EDM' });
        await openMixer(page);
    });

    test('channel width moves from normal to wide', async ({ page }) => {
        await page.getByRole('button', { name: 'Mixer options', exact: true }).click();
        await expect(page.getByRole('menuitemradio', { name: 'Normal', exact: true })).toBeChecked();
        const wide = page.getByRole('menuitemradio', { name: 'Wide', exact: true });
        await wide.click();
        await expect(wide).toBeChecked();
    });

    test('Clap send to Reverb Plate starts at the template level and steps up', async ({ page }) => {
        await showSends(page);
        const clap = page.getByRole('row', { name: 'Clap channel', exact: true });
        const send = clap.getByRole('slider', { name: 'Send to Reverb Plate', exact: true });
        await send.scrollIntoViewIfNeeded();
        await expect(send).toHaveAttribute('aria-valuenow', '85');
        await send.focus();
        await page.keyboard.press('ArrowRight');
        await expect(send).toHaveAttribute('aria-valuenow', '86');
    });

    test('Clap Reverb Plate send starts post-fader and moves to pre from its row menu', async ({ page }) => {
        await showSends(page);
        const clap = page.getByRole('row', { name: 'Clap channel', exact: true });
        const send = clap.getByRole('slider', { name: 'Send to Reverb Plate', exact: true });
        const row = clap.getByRole('group', { name: /^Reverb Plate(, pre-fader)?$/ });
        await row.scrollIntoViewIfNeeded();
        await expect(row).toHaveAccessibleName('Reverb Plate');

        // A right click on the row opens its menu and leaves the level where it was.
        await row.click({ button: 'right' });
        await expect(send).toHaveAttribute('aria-valuenow', '85');
        await page.getByRole('menuitemcheckbox', { name: 'Pre-fader' }).click();

        await expect(row).toHaveAccessibleName('Reverb Plate, pre-fader');
        await expect(send).toHaveAttribute('aria-valuenow', '85');
    });
});
