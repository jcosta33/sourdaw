import { expect, test } from './e2eTest';
import { launch_new_project, open_playback_options, setupWorkspace } from './e2eUtils';

test.describe('Metronome volume arm', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.locator('#main-content').click();
    });

    test('the volume is offered with the metronome off and keeps its value through a toggle', async ({ page }) => {
        const metronome = page.getByRole('button', { name: 'Metronome', exact: true });
        const volume = page.getByRole('slider', { name: /^Metronome volume:/ });

        let options = await open_playback_options(page);
        await expect(volume).toHaveAttribute('aria-valuenow', '0.5');
        await options.close();

        await metronome.click();
        await expect(metronome).toHaveAttribute('aria-pressed', 'true');
        options = await open_playback_options(page);

        await volume.focus();
        await page.keyboard.press('ArrowRight');
        await expect(volume).not.toHaveAttribute('aria-valuenow', '0.5');
        const raised = await volume.getAttribute('aria-valuenow');
        await options.close();

        await metronome.click();
        await expect(metronome).not.toHaveAttribute('aria-pressed', 'true');
        await open_playback_options(page);
        await expect(volume).toHaveAttribute('aria-valuenow', raised ?? '');
    });
});
