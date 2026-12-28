import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

// The transport playhead readout switches between musical (bar.beat.tick) and wall-clock
// (mm:ss.mmm) on click. The toggle is the readout's own onClick (toggleTimeDisplayMode).
// This asserts the real state change: the format of the position swaps.
const MUSICAL = /^\d+\.\d+\.\d{3}$/;
const WALL_CLOCK = /^\d{2}:\d{2}\.\d{3}$/;

test.describe('Transport time-display toggle — Bars ↔ Time', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('clicking the playhead readout swaps the position between Bars and Time', async ({ page }) => {
        const playhead = page.getByRole('button', { name: /Playhead position/i });

        // Default is musical.
        await expect(playhead).toBeVisible();
        await expect(playhead).toHaveText(MUSICAL);

        // Toggle to wall-clock.
        await playhead.click();
        await expect(playhead).toHaveText(WALL_CLOCK);
        await expect(playhead).toHaveAccessibleName('Playhead position — click to switch to bars and beats');

        // Toggle back restores the musical position.
        await playhead.click();
        await expect(playhead).toHaveText(MUSICAL);
    });
});
