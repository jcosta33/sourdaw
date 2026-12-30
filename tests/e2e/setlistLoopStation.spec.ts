import { type Locator } from '@playwright/test';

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
            const next = page.getByRole('button', { name: 'Next, Song 2', exact: true });
            await expect(prev).toBeVisible();
            await expect(prev).toBeDisabled();
            await expect(next).toBeVisible();
            await expect(next).toBeEnabled();
        });

        test('Space stays with the transport after the mouse has pressed a row and a step key', async ({ page }) => {
            const add = page.getByTestId('setlist-add-item');
            await add.click();
            await add.click();
            await add.click();
            const rows = page.getByRole('grid', { name: 'Setlist items' }).getByRole('row');
            const play = page.getByTestId('transport-play');

            // 40px in is on the row's number, clear of its controls.
            await rows.nth(1).click({ position: { x: 40, y: 17 } });
            await expect(rows.nth(1)).toBeFocused();
            await page.keyboard.press('Space');
            await expect(play).toHaveAttribute('aria-label', 'Pause');

            // The press that reaches the end of the set makes the key unavailable, and lets its focus go.
            const next = page.getByRole('button', { name: /^Next, / });
            await next.click();
            await expect(next).toBeDisabled();
            await expect(next).not.toBeFocused();
            await page.keyboard.press('Space');
            await expect(play).toHaveAttribute('aria-label', 'Play');
        });

        test('Auto-advance, Count-in and Add share a second line in a narrow panel', async ({ page }) => {
            const toolbar = page.getByRole('toolbar', { name: 'Setlist' });
            // A little narrower than the panel in a 900px window.
            await toolbar.evaluate((element) => element.parentElement?.style.setProperty('width', '380px'));
            await expect(toolbar).toHaveCSS('width', '380px');

            const middleOf = async (target: Locator): Promise<number> => {
                const box = await target.boundingBox();
                if (box === null) {
                    throw new Error('A toolbar part is not drawn');
                }
                return box.y + box.height / 2;
            };
            const firstLine = await middleOf(toolbar.getByRole('button', { name: 'Untitled Setlist' }));
            expect(await middleOf(toolbar.getByText('0 of 0'))).toBeCloseTo(firstLine, 0);
            expect(await middleOf(toolbar.getByText('0:00 remaining'))).toBeCloseTo(firstLine, 0);

            const secondLine = await middleOf(toolbar.getByRole('button', { name: /^Auto-advance: / }));
            expect(secondLine).toBeGreaterThan(firstLine + 20);
            const countIn = toolbar.getByRole('spinbutton', { name: 'Count-in bars' });
            expect(await middleOf(countIn)).toBeCloseTo(secondLine, 0);
            const addKey = toolbar.getByRole('button', { name: 'Add setlist item' });
            expect(await middleOf(addKey)).toBeCloseTo(secondLine, 0);
        });

        // midiModSetlistDeep owns the auto-advance pressed-state change.
    });
});
