import { expect, test } from './e2eTest';
import { launch_new_project, open_transport_settings, setupWorkspace } from './e2eUtils';

test.describe('Metronome volume arm', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.locator('#main-content').click();
    });

    test('enabling metronome mounts volume and disabling removes it', async ({ page }) => {
        const metronome = page.getByRole('button', { name: 'Metronome', exact: true });
        const volume = page.getByRole('slider', { name: /^Metronome volume:/ });

        let settings = await open_transport_settings(page);
        await expect(volume).toHaveCount(0);
        await settings.close();

        await metronome.click();
        await expect(metronome).toHaveAttribute('aria-pressed', 'true');
        settings = await open_transport_settings(page);
        await expect(volume).toBeVisible();
        await expect(volume).toHaveAttribute('aria-valuenow', '0.5');

        await volume.focus();
        await page.keyboard.press('ArrowRight');
        await expect(volume).not.toHaveAttribute('aria-valuenow', '0.5');
        await settings.close();

        await metronome.click();
        await expect(metronome).not.toHaveAttribute('aria-pressed', 'true');
        await open_transport_settings(page);
        await expect(volume).toHaveCount(0);
    });
});
