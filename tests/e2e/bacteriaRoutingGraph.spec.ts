import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('Bacteria routing shows the selected signal path and stored lane override', async ({ page }) => {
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
    const routing = page.getByRole('group', { name: 'Routing', exact: true });
    await expect(routing.getByRole('button', { name: 'Serial', exact: true })).toHaveAttribute('aria-pressed', 'true');
    const transport = page.getByRole('group', { name: 'Playback controls' });
    await expect(transport.getByRole('button', { name: 'Play', exact: true })).toHaveCount(1);
    await expect(transport.getByRole('button', { name: 'Pause', exact: true })).toHaveCount(0);
    const signalPath = page.getByRole('grid', { name: 'Signal path' });
    await expect(signalPath.getByRole('button', { name: 'Band 1', exact: true })).toBeVisible();
    await expect(signalPath.getByRole('row')).toHaveCount(1);
    await routing.getByRole('button', { name: 'Mid/side', exact: true }).click();
    await expect(page.getByText('Side passes direct', { exact: true })).toBeVisible();
    await page.getByRole('group', { name: 'Bands', exact: true }).getByRole('button', { name: '6' }).click();
    const band6 = signalPath.getByRole('button', { name: 'Band 6', exact: true });
    await expect(band6).toHaveAccessibleDescription('Not used');
    await routing.getByRole('button', { name: 'Parallel', exact: true }).click();
    await expect(page.getByRole('slider', { name: 'Crossover 5', exact: true })).toBeVisible();
    const strands = page.locator('[data-lane] [data-strand]');
    await expect(strands).toHaveCount(6);
    const before = await strands.evaluateAll((paths) => paths.map((path) => path.getAttribute('d')));
    await expect(page.getByRole('button', { name: 'About Band 1 routing', exact: true })).toBeVisible();
    const override = page
        .getByRole('group', { name: 'Band 1 routing', exact: true })
        .getByRole('button', { name: 'Mid/side', exact: true });
    await expect(override).toHaveAttribute('aria-pressed', 'false');
    await override.click();
    await expect(override).toHaveAttribute('aria-pressed', 'true');
    const parallel = routing.getByRole('button', { name: 'Parallel', exact: true });
    await expect(parallel).toHaveAttribute('aria-pressed', 'true');
    await expect
        .poll(() => strands.evaluateAll((paths) => paths.map((path) => path.getAttribute('d'))))
        .toEqual(before);
    const band1 = signalPath.getByRole('button', { name: 'Band 1', exact: true });
    await band1.click();
    await expect(band1).toHaveAttribute('aria-current', 'true');
    await signalPath.getByRole('button', { name: /^Band 1 Phaser/ }).click();
    const enabled = page
        .getByRole('group', { name: 'Band 1 Phaser', exact: true })
        .getByRole('button', { name: 'Phaser', exact: true });
    if ((await enabled.getAttribute('aria-pressed')) !== 'true') {
        await enabled.click();
    }
    await expect(enabled).toHaveAttribute('aria-pressed', 'true');
    await expect(signalPath.getByRole('button', { name: 'Band 1 Phaser, on', exact: true })).toBeVisible();
    await expect(transport.getByRole('button', { name: 'Play', exact: true })).toHaveCount(1);
    await expect(transport.getByRole('button', { name: 'Pause', exact: true })).toHaveCount(0);
});
