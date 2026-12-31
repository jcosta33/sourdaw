import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

async function openLevain(page: Page): Promise<void> {
    const browser = page.getByRole('complementary', { name: 'Browser panel' });
    await browser.getByRole('tab', { name: 'Instruments', exact: true }).click();
    await browser.getByRole('button', { name: /^Levain/ }).click();
    await expect(page.getByRole('button', { name: 'Close Levain' })).toBeVisible({
        timeout: 30_000,
    });
}

test.describe('Levain family filter', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openLevain(page);
        const deviceWindow = page.getByRole('dialog', { name: 'Levain', exact: true });
        await deviceWindow.getByRole('button', { name: 'Instruments', exact: true }).click();
    });

    test('Brass hides Solo Violin and Flutes, keeps Trumpets, and All restores Solo Violin', async ({ page }) => {
        const list = page.getByRole('dialog', { name: 'Levain instruments', exact: true });
        const families = list.getByRole('group', { name: 'Filter instruments by family' });
        const lineup = list.getByRole('group', { name: 'Instruments', exact: true });
        const all = families.getByRole('button', { name: 'All', exact: true });
        const brass = families.getByRole('button', { name: 'Brass', exact: true });
        const soloViolin = lineup.getByRole('button', { name: /Solo Violin/ });
        const trumpets = lineup.getByRole('button', { name: /Trumpets/ });
        const flutes = lineup.getByRole('button', { name: /Flutes/ });

        await expect(all).toHaveAttribute('aria-pressed', 'true');
        await expect(soloViolin).toBeVisible();
        await expect(trumpets).toBeVisible();
        await expect(flutes).toBeVisible();

        await brass.click();

        await expect(brass).toHaveAttribute('aria-pressed', 'true');
        await expect(all).not.toHaveAttribute('aria-pressed', 'true');
        await expect(trumpets).toBeVisible();
        await expect(soloViolin).toHaveCount(0);
        await expect(flutes).toHaveCount(0);

        await all.click();

        await expect(all).toHaveAttribute('aria-pressed', 'true');
        await expect(soloViolin).toBeVisible();
        await expect(trumpets).toBeVisible();
        await expect(flutes).toBeVisible();
    });
});
