import { expect, test } from './e2eTest';
import { add_midi_track, launch_new_project, setupWorkspace } from './e2eUtils';

test.describe('Bottom Dock — Setlist & Loop Station', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.getByRole('button', { name: 'Toggle bottom dock' }).click();
    });

    test.describe('Loop Station', () => {
        test.beforeEach(async ({ page }) => {
            await page.locator('#bottom-dock-tab-loopStation').click();
        });

        test('Can arm and disarm the loop station with state change', async ({ page }) => {
            const arm = page.getByRole('button', { name: 'Arm loop station', exact: true });
            await expect(arm).toHaveAttribute('aria-pressed', 'false');
            await arm.click();
            await expect(arm).toHaveAttribute('aria-pressed', 'true', { timeout: 5000 });

            await arm.click();
            await expect(arm).toHaveAttribute('aria-pressed', 'false', { timeout: 5000 });
        });

        test('Arming a project with no launchable track shows the empty state and no slots grid', async ({ page }) => {
            const arm = page.getByRole('button', { name: 'Arm loop station', exact: true });
            await expect(arm).toHaveAttribute('aria-pressed', 'false');
            await arm.click();
            await expect(arm).toHaveAttribute('aria-pressed', 'true', { timeout: 5000 });

            await expect(page.getByText('No tracks to loop')).toBeVisible();
            await expect(page.getByRole('grid', { name: 'Loop slots' })).toHaveCount(0);
        });

        test('Arming reveals the loop slots grid with a Create-row control', async ({ page }) => {
            await add_midi_track(page);
            const arm = page.getByRole('button', { name: 'Arm loop station', exact: true });
            await expect(arm).toHaveAttribute('aria-pressed', 'false');
            await arm.click();
            await expect(arm).toHaveAttribute('aria-pressed', 'true', { timeout: 5000 });

            // The slots grid renders once armed.
            const grid = page.getByRole('grid', { name: 'Loop slots' });
            await expect(grid).toBeVisible({ timeout: 5000 });

            // The create-row control is present and clickable.
            const create = page.getByRole('button', { name: /Create loop slot row/i });
            await expect(create.first()).toBeVisible();
        });

        test('Loop station has stop-all and fixed-length controls', async ({ page }) => {
            await expect(page.getByRole('button', { name: 'Stop all loops' })).toBeVisible();
            const fixed = page.getByRole('spinbutton', { name: /Fixed loop length/i });
            await expect(fixed).toBeVisible();
        });

        test('Stop all loops is clickable', async ({ page }) => {
            const stop_all = page.getByRole('button', { name: 'Stop all loops' });
            await stop_all.click();
            await page.waitForTimeout(300);
            await expect(stop_all).toBeVisible();
        });
    });

    test.describe('Setlist', () => {
        test.beforeEach(async ({ page }) => {
            await page.locator('#bottom-dock-tab-setlist').click();
        });

        // setlistLoopStationTestId owns Add and the named new item.

        test('Previous and next keys are offered once the set has songs', async ({ page }) => {
            const add = page.getByTestId('setlist-add-item');
            await add.click();
            await add.click();

            const prev = page.getByRole('button', { name: 'Previous song', exact: true });
            const next = page.getByRole('button', { name: 'Next song, Song 2', exact: true });
            await expect(prev).toBeVisible();
            await expect(prev).toBeDisabled();
            await expect(next).toBeVisible();
            await expect(next).toBeEnabled();
        });

        // midiModSetlistDeep owns the auto-advance pressed-state change.
    });
});
