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

test.describe('Levain Articulations section', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openLevain(page);
    });

    test('Staccato takes the Long latch exclusively, then Close Levain unmounts the panel', async ({ page }) => {
        await expect(page.getByRole('status', { name: 'Engine ready' })).toBeVisible({ timeout: 30_000 });

        const sections = page.getByRole('combobox', { name: 'Levain section' });
        await sections.selectOption('Articulations');
        await expect(sections).toHaveValue('Articulations');

        const rail = page.getByRole('region', { name: 'Articulations' });
        const long = rail.getByRole('button', { name: 'Long C1' });
        const staccato = rail.getByRole('button', { name: 'Staccato F1' });

        await expect(long).toHaveAttribute('aria-pressed', 'true');
        await expect(staccato).not.toHaveAttribute('aria-pressed', 'true');

        await staccato.focus();
        await staccato.press('Enter');

        await expect(staccato).toHaveAttribute('aria-pressed', 'true');
        await expect(long).not.toHaveAttribute('aria-pressed', 'true');
        await expect(rail.locator('button[aria-pressed="true"]')).toHaveCount(1);

        const close = page.getByRole('button', { name: 'Close Levain' });
        await close.click();
        await expect(close).toHaveCount(0);
        await expect(rail).toHaveCount(0);
        await expect(
            page.getByRole('complementary', { name: 'Browser panel' }).getByRole('button', { name: /^Levain/ })
        ).toBeFocused();
    });
});
