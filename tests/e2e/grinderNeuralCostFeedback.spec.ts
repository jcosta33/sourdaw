import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('neural cost feedback follows the selected mode and CPU budget', async ({ page }) => {
    test.setTimeout(120_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record or import' }).click();
    await page.getByLabel('Add device').click();
    await page.getByRole('menuitem', { name: /Grinder/i }).click();
    await expect(page.getByRole('button', { name: 'Bypass Grinder' })).toBeVisible();
    const transport = page.getByRole('group', { name: 'Playback controls' });
    await transport.getByRole('button', { name: 'Play', exact: true }).click();
    try {
        await page
            .getByRole('complementary', { name: 'Inspector panel', exact: true })
            .getByText('Grinder', { exact: true })
            .click();
        await expect(page.getByRole('button', { name: 'Close Grinder' })).toBeVisible();
        await page
            .getByRole('group', { name: 'Grinder sections' })
            .getByRole('button', { name: 'Neural', exact: true })
            .click();
        const costLabels = page.getByText('Est. cost', { exact: true });
        await expect(costLabels).toHaveCount(2);
        await expect(costLabels.nth(0)).toBeVisible();
        await expect(costLabels.nth(1)).toBeVisible();
        await expect(page.getByText(/^Warmup \d+% · Estimated neural cost 48% \(inactive\)$/)).toBeVisible();
        await page.getByRole('button', { name: /Factory Amp A/ }).click();
        await page.getByRole('button', { name: /^Hybrid/ }).click();
        await expect(page.getByText(/^Warmup \d+% · Estimated neural cost 48%$/)).toBeVisible();
        const budget = page.getByRole('slider', { name: 'CPU', exact: true });
        await expect(budget).toHaveAttribute('aria-valuenow', '1');
        await budget.focus();
        await budget.press('ArrowLeft');
        await expect(budget).toHaveAttribute('aria-valuenow', '0');
        await expect(page.getByText(/^Warmup \d+% · Estimated neural cost 35%$/)).toBeVisible();
        await page.getByRole('button', { name: /^Circuit/ }).click();
        await expect(page.getByText(/^Warmup \d+% · Estimated neural cost 35% \(inactive\)$/)).toBeVisible();
    } finally {
        const closePanel = page.getByRole('button', { name: 'Close Grinder', exact: true });
        if (await closePanel.isVisible()) {
            await closePanel.click();
        }
        await transport.getByRole('button', { name: 'Stop', exact: true }).click();
    }
});
