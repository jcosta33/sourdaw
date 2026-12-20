import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('Bacteria Route shows the selected signal path and stored lane override', async ({ page }) => {
    test.setTimeout(120000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add Audio Track');
    await page
        .getByRole('option')
        .filter({ has: page.getByText('Add Audio Track', { exact: true }) })
        .click();
    const inspector = page.getByRole('complementary', { name: 'Inspector panel', exact: true });
    await inspector.getByRole('button', { name: 'Add device' }).click();
    await page.getByRole('menuitem', { name: 'Bacteria', exact: true }).click();
    await inspector.getByRole('button', { name: 'Bypass Bacteria' }).waitFor();
    await inspector.getByText('Bacteria', { exact: true }).first().click();
    const tasks = page.getByRole('group', { name: 'Bacteria tasks' });
    await tasks.getByRole('button', { name: 'Route', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Serial', exact: true })).toHaveAttribute('aria-pressed', 'true');
    const transport = page.getByRole('group', { name: 'Playback controls' });
    await expect(transport.getByRole('button', { name: 'Play', exact: true })).toHaveCount(1);
    await expect(transport.getByRole('button', { name: 'Pause', exact: true })).toHaveCount(0);
    const graph = page.getByRole('img', { name: 'Bacteria signal routing' });
    await expect(graph.locator('g').getByText('Band 1', { exact: true })).toBeVisible();
    await expect(graph.locator('path')).toHaveCount(2);
    await page.getByRole('button', { name: 'Mid/side', exact: true }).click();
    await expect(graph.locator('g').getByText('Direct Side', { exact: true })).toBeVisible();
    await tasks.getByRole('button', { name: 'Split', exact: true }).click();
    await page.getByRole('button', { name: '6 bands', exact: true }).click();
    await tasks.getByRole('button', { name: 'Route', exact: true }).click();
    const band6 = graph.locator('g').filter({ has: page.getByText('Band 6', { exact: true }) });
    await expect(band6.getByText('Band 6', { exact: true })).toBeVisible();
    await expect(band6.getByText('Unused', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Parallel', exact: true }).click();
    await expect(graph.locator('g').getByText('Crossover', { exact: true })).toBeVisible();
    await expect(graph.locator('g').getByText('Sum', { exact: true })).toBeVisible();
    const before = await graph.locator('path').evaluateAll((paths) => paths.map((path) => path.getAttribute('d')));
    const overrides = page.getByText('Lane overrides', { exact: true }).locator('..').locator('..').locator('..');
    await expect(overrides).toContainText('Stored only');
    const override = overrides
        .getByText('Band 1', { exact: true })
        .locator('..')
        .getByRole('button', { name: 'M/S', exact: true });
    await expect(override).toHaveAttribute('aria-pressed', 'false');
    await override.click();
    await expect(override).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Parallel', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect
        .poll(() => graph.locator('path').evaluateAll((paths) => paths.map((path) => path.getAttribute('d'))))
        .toEqual(before);
    await tasks.getByRole('button', { name: 'Bands', exact: true }).click();
    const band1 = page.getByRole('row', { name: 'Band 1', exact: true });
    await band1.click();
    await expect(band1).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: 'Phaser', exact: true }).click();
    const enabled = page.getByRole('button', { name: 'Enabled', exact: true });
    if ((await enabled.getAttribute('aria-pressed')) !== 'true') {
        await enabled.click();
    }
    await expect(enabled).toHaveAttribute('aria-pressed', 'true');
    await tasks.getByRole('button', { name: 'Route', exact: true }).click();
    const graphBand1 = graph.locator('g').filter({ has: page.getByText('Band 1', { exact: true }) });
    await expect(graphBand1.getByText('Phaser', { exact: true })).toBeVisible();
    await expect(transport.getByRole('button', { name: 'Play', exact: true })).toHaveCount(1);
    await expect(transport.getByRole('button', { name: 'Pause', exact: true })).toHaveCount(0);
});
