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
        const inactiveLabels = page.getByText('Estimated neural cost (inactive)', { exact: true });
        const activeLabels = page.getByText('Estimated neural cost', { exact: true });
        await expect(inactiveLabels).toHaveCount(2);
        await expect(inactiveLabels.nth(0)).toBeVisible();
        await expect(inactiveLabels.nth(1)).toBeVisible();
        await expect(activeLabels).toHaveCount(0);
        await expect(page.getByText(/^Warmup \d+% · Estimated neural cost 48% \(inactive\)$/)).toBeVisible();
        await page.getByRole('button', { name: /Factory Amp A/ }).click();
        await page.getByRole('button', { name: /^Hybrid/ }).click();
        await expect(activeLabels).toHaveCount(2);
        await expect(activeLabels.nth(0)).toBeVisible();
        await expect(activeLabels.nth(1)).toBeVisible();
        await expect(inactiveLabels).toHaveCount(0);
        await expect(page.getByText(/^Warmup \d+% · Estimated neural cost 48%$/)).toBeVisible();
        const budget = page.getByRole('slider', { name: 'CPU Budget', exact: true });
        await expect(budget).toHaveAttribute('aria-valuenow', '1');
        await budget.focus();
        await budget.press('ArrowLeft');
        await expect(budget).toHaveAttribute('aria-valuenow', '0');
        await expect(page.getByText(/^Warmup \d+% · Estimated neural cost 35%$/)).toBeVisible();
        await page.getByRole('button', { name: /^Circuit/ }).click();
        await expect(inactiveLabels).toHaveCount(2);
        await expect(inactiveLabels.nth(0)).toBeVisible();
        await expect(inactiveLabels.nth(1)).toBeVisible();
        await expect(activeLabels).toHaveCount(0);
        await expect(page.getByText(/^Warmup \d+% · Estimated neural cost 35% \(inactive\)$/)).toBeVisible();
        const dialog = page.getByRole('dialog', { name: 'Grinder', exact: true });
        await dialog.getByRole('separator', { name: 'Resize Grinder width', exact: true }).press('Home');
        await dialog.getByRole('separator', { name: 'Resize Grinder height', exact: true }).press('Home');
        await expect
            .poll(async () => {
                const bounds = await dialog.boundingBox();
                if (bounds === null) {
                    throw new Error('Grinder dialog has no bounds');
                }
                return [Math.round(bounds.width), Math.round(bounds.height)];
            })
            .toEqual([320, 160]);
        await expect(inactiveLabels).toHaveCount(2);
        for (const label of await inactiveLabels.all()) {
            await expect(label).toBeVisible();
            await expect.poll(() => label.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
            await expect
                .poll(() => label.evaluate((element) => element.scrollHeight <= element.clientHeight))
                .toBe(true);
        }
    } finally {
        const closePanel = page.getByRole('button', { name: 'Close Grinder', exact: true });
        if (await closePanel.isVisible()) {
            await closePanel.click();
        }
        await transport.getByRole('button', { name: 'Stop', exact: true }).click();
    }
});
