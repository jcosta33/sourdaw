import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import {
    LOOP_TRACK_NAME,
    openLoopStationWithStereoInput,
    waitForLoopStationInputFrames,
} from './loopStationAudioFixture';

import type { Page } from '@playwright/test';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function openTab(page: Page, tabId: string): Promise<void> {
    const dock = page.getByTestId('toggle-bottom-dock');
    if ((await dock.getAttribute('aria-pressed')) === 'false') {
        await dock.click();
        await page.waitForTimeout(500);
    }
    const tab = page.locator(`#bottom-dock-tab-${tabId}`);
    if (await tab.isVisible().catch(() => false)) {
        await tab.click();
        await page.waitForTimeout(500);
    }
}

async function recordFirstPass(page: Page): Promise<void> {
    const region = page.getByRole('region', { name: 'Loop station' });
    await region.getByRole('button', { name: `New slot, row 1 on ${LOOP_TRACK_NAME}` }).click();
    const record = region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}` });
    await record.click();
    await expect(region.getByText('Recording', { exact: true })).toBeVisible();
    await waitForLoopStationInputFrames(page);
    await region.getByRole('button', { name: `Finish slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
    await expect(region.getByText('1 layer', { exact: true })).toBeVisible();
    await expect(region.getByText('Playing', { exact: true })).toBeVisible();
}

test.describe('Loop station slot buttons — stop/play/undo/clear per slot', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await openLoopStationWithStereoInput(page);
    });

    test('stop slot then play slot flip the slot state label', async ({ page }) => {
        const region = page.getByRole('region', { name: 'Loop station' });
        await recordFirstPass(page);
        await expect(region.getByText('Playing', { exact: true })).toBeVisible();

        await region.getByRole('button', { name: `Stop slot 1 on ${LOOP_TRACK_NAME}` }).click();
        await expect(region.getByText('Stopped', { exact: true })).toBeVisible();
        await expect(region.getByText('Playing', { exact: true })).toHaveCount(0);

        await region.getByRole('button', { name: `Play slot 1 on ${LOOP_TRACK_NAME}` }).click();
        await expect(region.getByText('Playing', { exact: true })).toBeVisible();
        await expect(region.getByText('Stopped', { exact: true })).toHaveCount(0);
    });

    test('undoing the sole captured layer empties the slot and disables Play', async ({ page }) => {
        const region = page.getByRole('region', { name: 'Loop station' });
        await recordFirstPass(page);
        const undo = region.getByRole('button', { name: `Undo last layer on slot 1 for ${LOOP_TRACK_NAME}` });
        await undo.click();
        await expect(region.getByText('Empty', { exact: true })).toBeVisible();
        await expect(region.getByText('1 layer', { exact: true })).toHaveCount(0);
        await expect(region.getByRole('button', { name: `Play slot 1 on ${LOOP_TRACK_NAME}` })).toBeDisabled();
        // With nothing left to take back, Undo is not offered at all.
        await expect(undo).toHaveCount(0);
    });

    test('clear slot resets the slot to empty and disables gated buttons', async ({ page }) => {
        const region = page.getByRole('region', { name: 'Loop station' });
        await recordFirstPass(page);
        await expect(region.getByText('Playing', { exact: true })).toBeVisible();

        const more = region.getByRole('button', { name: `More actions for slot 1 on ${LOOP_TRACK_NAME}` });
        await more.click();
        await page.getByRole('button', { name: `Clear loop, slot 1 on ${LOOP_TRACK_NAME}` }).click();
        await expect(region.getByText('Empty', { exact: true })).toBeVisible();
        await expect(region.getByText('1 layer', { exact: true })).toHaveCount(0);
        // The keys that went with the loop leave focus on its cell, not on the page.
        await expect(region.getByRole('group', { name: `Slot 1 on ${LOOP_TRACK_NAME}` })).toBeFocused();

        await expect(region.getByRole('button', { name: `Play slot 1 on ${LOOP_TRACK_NAME}` })).toBeDisabled();
        await expect(more).toHaveCount(0);
        await expect(
            region.getByRole('button', { name: `Undo last layer on slot 1 for ${LOOP_TRACK_NAME}` })
        ).toHaveCount(0);
    });
});

test.describe('Session view — stop all clips', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);

        // The session grid only draws slots whose track holds a clip, and a
        // fresh project has none (the EDM template's arrangement clips do not
        // surface in the session grid either). Add a MIDI track with one clip
        // so a slot is launchable.
        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();
        const timeline = page.getByLabel('Timeline editor surface');
        await timeline.click({ button: 'right', position: { x: 300, y: 30 } });
        await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
        await page.waitForTimeout(500);

        await openTab(page, 'session');
    });

    test('stop all clips deactivates a launched slot', async ({ page }) => {
        const stopAll = page.getByRole('button', { name: 'Stop all clips' });
        await expect(stopAll).toBeVisible();

        // A click toggles that track's launched slot, which the clip says and
        // shows with a lamp.
        const slot = page.getByRole('button', { name: /^MIDI 1 scene 1 - / });
        await expect(slot).toHaveAttribute('aria-pressed', 'false');
        await slot.click();
        await expect(slot).toHaveAttribute('aria-pressed', 'true');
        await expect(slot.locator('.daw-led')).toBeVisible();

        await stopAll.click();
        await expect(slot).toHaveAttribute('aria-pressed', 'false');
        await expect(slot.locator('.daw-led')).toHaveCount(0);

        await expect(page.getByTestId('transport-play')).toBeVisible();
    });
});
