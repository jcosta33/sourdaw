import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

async function openBottomDock(page: Page): Promise<void> {
    const toggle = page.getByRole('button', { name: 'Mixer: toggle bottom dock', exact: true });
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') {
        await toggle.click();
    }
    await expect(page.getByRole('tablist', { name: 'Bottom dock' })).toBeVisible();
}

test.describe('Bottom dock routing', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openBottomDock(page);
    });

    test('Routing tab replaces the mixer with the routing matrix', async ({ page }) => {
        await expect(page.getByRole('region', { name: 'Mixer panel' })).toBeVisible();

        await page.getByRole('tab', { name: 'Routing', exact: true }).click();
        await expect(page.getByRole('tab', { name: 'Routing', exact: true })).toHaveAttribute('aria-selected', 'true');
        await expect(page.getByRole('region', { name: 'Mixer panel' })).toHaveCount(0);
        const routing = page.getByRole('tabpanel', { name: 'Routing' });
        const matrix = routing.getByRole('region', { name: 'Routing matrix' });
        await expect(matrix).toBeVisible();
        await expect(matrix.getByText('No buses yet', { exact: true })).toBeVisible();
        await expect(matrix.getByText('Master', { exact: true })).toBeVisible();

        await page.getByRole('button', { name: 'Toggle bottom dock' }).click();
        await expect(routing).toHaveCount(0);
    });
});
