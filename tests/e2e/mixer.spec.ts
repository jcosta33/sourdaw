import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test.describe('Mixer & Routing', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        // Add a track using the empty state button to have a channel strip
        const emptyStateAudioButton = page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record' });
        await emptyStateAudioButton.waitFor({ state: 'visible' });
        await emptyStateAudioButton.click();

        // Wait for the track to appear
        const trackList = page.getByRole('grid', { name: /Track list/i }).first();
        const newTrackRow = trackList.getByRole('row').filter({ hasText: /Audio/i }).first();
        await newTrackRow.waitFor({ state: 'visible' });

        // Open the mixer using the UI button to avoid triggering AI parsing
        await page.getByLabel('Toggle bottom dock').click();

        // Wait for Mixer panel to render
        const mixerPanel = page.getByRole('region', { name: 'Mixer panel' });
        await expect(mixerPanel).toBeVisible();
    });

    test('Can toggle mute and solo on a channel strip', async ({ page }) => {
        // Find the channel strip for the audio track
        const channelStrip = page.getByRole('row', { name: /Audio 1 channel/i });
        await expect(channelStrip).toBeVisible();

        // Find and click the Mute button
        const muteButton = channelStrip.getByRole('button', { name: 'Mute' });
        await expect(muteButton).toBeVisible();
        await muteButton.click();

        // Assert Mute changes state (now aria-label should be 'Unmute')
        const unmuteButton = channelStrip.getByRole('button', { name: 'Unmute' });
        await expect(unmuteButton).toBeVisible();

        // Find and click the Solo button
        const soloButton = channelStrip.getByRole('button', { name: 'Solo' });
        await expect(soloButton).toBeVisible();
        await soloButton.click();

        // Assert Solo changes state
        const unsoloButton = channelStrip.getByRole('button', { name: 'Unsolo' });
        await expect(unsoloButton).toBeVisible();
    });

    test('Can open the output routing menu', async ({ page }) => {
        const channelStrip = page.getByRole('row', { name: /Audio 1 channel/i });
        await expect(channelStrip).toBeVisible();

        await page.getByRole('button', { name: 'Mixer options' }).click();
        await page.getByRole('menuitemcheckbox', { name: 'Inputs and Outputs' }).click();
        await page.keyboard.press('Escape');

        // The IO section has a button for Output routing. It displays 'Master' by default.
        const outputButton = channelStrip.getByRole('button', { name: /Master/i }).first();
        await expect(outputButton).toBeVisible();
        await outputButton.click();

        // The routing popup should appear with a menu role
        const routingMenu = page.getByRole('menu', { name: /Output routing/i });
        await expect(routingMenu).toBeVisible();

        // Assert that 'Master' is an option
        const masterOption = routingMenu.getByRole('menuitemradio', { name: /Master/i });
        await expect(masterOption).toBeVisible();
    });
});
