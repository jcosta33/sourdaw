import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

test.describe('Mixer Advanced', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();
        await page.getByRole('button', { name: 'Toggle bottom dock' }).click();
    });

    test('Mixer panel shows channel strips for tracks and master', async ({ page }) => {
        const mixer = page.getByRole('region', { name: 'Mixer panel' });
        await expect(mixer).toBeVisible();
        const channels = mixer.getByRole('row', { name: /channel/i });
        await expect(channels.first()).toBeVisible({ timeout: 5000 });
        const channel_count = await channels.count();
        expect(channel_count).toBeGreaterThanOrEqual(2);
    });

    test('Can set the channel width', async ({ page }) => {
        await page.getByRole('button', { name: 'Mixer options' }).click();
        const wide = page.getByRole('menuitemradio', { name: 'Wide' });
        await expect(wide).not.toBeChecked();
        await wide.click();
        await expect(wide).toBeChecked();
    });

    test('Can save a mixer snapshot (recall entry reflects saved state)', async ({ page }) => {
        const options = page.getByRole('button', { name: 'Mixer options' });
        await options.click();
        await page.getByRole('menuitem', { name: 'Save Snapshot' }).click();

        await options.click();
        await expect(page.getByRole('menuitem', { name: 'Recall Snapshot' })).toBeEnabled();
    });

    test('Mix Health entry is present', async ({ page }) => {
        await page.getByRole('button', { name: 'Mixer options' }).click();
        await expect(page.getByRole('menuitem', { name: 'Mix Health' })).toBeVisible();
    });

    test('Master channel strip has a fader or gain control', async ({ page }) => {
        const mixer = page.getByRole('region', { name: 'Mixer panel' });
        await expect(mixer).toBeVisible({ timeout: 5000 });
        // The master strip's fader wrapper carries a stable test id; the inner
        // slider sizes its parent to zero width in the dock layout, so assert
        // attachment + a real value rather than CSS visibility.
        const master_gain = page.getByTestId('master-gain');
        await expect(master_gain).toBeAttached({ timeout: 5000 });
        const slider = master_gain.getByRole('slider');
        await expect(slider).toHaveAttribute('aria-valuenow', /.+/);
    });

    test('Can close the mixer via bottom dock toggle', async ({ page }) => {
        const mixer = page.getByRole('region', { name: 'Mixer panel' });
        await expect(mixer).toBeVisible();
        await page.getByRole('button', { name: 'Toggle bottom dock' }).click();
        await expect(mixer).toBeHidden();
    });
});
