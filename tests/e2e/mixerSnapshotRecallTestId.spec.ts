import { expect, test } from './e2eTest';
import { launch_from_template, setupWorkspace } from './e2eUtils';

test.describe('Mixer snapshot recall — restores saved state', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: /EDM/i });
        const dock = page.getByRole('button', { name: 'Mixer: toggle bottom dock', exact: true });
        if ((await dock.getAttribute('aria-pressed')) !== 'true') {
            await dock.click();
        }
        await expect(page.getByRole('region', { name: 'Mixer panel', exact: true })).toBeVisible();
    });

    test('recall restores the gain value saved in a snapshot', async ({ page }) => {
        const mixer = page.getByRole('region', { name: 'Mixer panel', exact: true });
        const kick = mixer.getByRole('row', { name: 'Kick channel', exact: true });
        const gainSlider = kick.getByRole('slider', { name: 'Kick gain', exact: true });
        const options = page.getByRole('button', { name: 'Mixer options', exact: true });
        const recall = page.getByRole('menuitem', { name: 'Recall Snapshot', exact: true });

        await expect(gainSlider).toHaveAttribute('aria-valuenow', '0.8');
        await options.click();
        await expect(recall).toBeDisabled();
        await page.keyboard.press('Escape');

        await gainSlider.press('ArrowUp');
        await expect(gainSlider).toHaveAttribute('aria-valuenow', '0.81');

        await options.click();
        await page.getByRole('menuitem', { name: 'Save Snapshot', exact: true }).click();

        await gainSlider.press('Home');
        await expect(gainSlider).toHaveAttribute('aria-valuenow', '0');

        await options.click();
        await recall.click();
        const savedSnapshot = page.getByRole('menuitem', { name: 'Snapshot 1', exact: true });
        await expect(savedSnapshot).toBeVisible();
        await savedSnapshot.click();
        await expect(gainSlider).toHaveAttribute('aria-valuenow', '0.81');
    });
});
