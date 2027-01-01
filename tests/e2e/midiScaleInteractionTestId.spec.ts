import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import {
    choosePianoRollScaleRoot,
    expectPianoRollOption,
    pianoRollTool,
    togglePianoRollOption,
    withPianoRollScaleWindow,
} from './helpers/pianoRollToolbar';
import { expectNewMidiClip } from './helpers/timelineClips';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function focusWorkspace(page: Page): Promise<void> {
    await page.locator('#main-content').click();
}

async function addMidiTrack(page: Page): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    const input = page.getByPlaceholder('Type a command...', { exact: true });
    await expect(input).toBeVisible();
    await input.fill('Add MIDI Track');
    await page.getByRole('option', { name: 'Add MIDI Track' }).click();
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(trackList).toBeVisible();
    await expect.poll(() => trackList.getByRole('row').count()).toBeGreaterThan(0);
}

async function openPianoRollOnNewClip(page: Page): Promise<void> {
    await addMidiTrack(page);
    const canvas = page.getByLabel('Timeline editor surface');
    await expect(canvas).toBeVisible();
    await canvas.click({ button: 'right', position: { x: 300, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await expectNewMidiClip(page, 'MIDI 1');
    await canvas.dblclick({ position: { x: 300, y: 30 } });
    await expect(page.getByLabel('Piano roll editor')).toBeVisible();
}

test.describe('Piano roll scale root and remaining toolbar modes', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await focusWorkspace(page);
        await openPianoRollOnNewClip(page);
    });

    test('scale root changes from C to D', async ({ page }) => {
        await withPianoRollScaleWindow(page, (scale) =>
            expect(scale.getByRole('radio', { name: 'C', exact: true })).toHaveAttribute('aria-checked', 'true')
        );
        await choosePianoRollScaleRoot(page, 'D');
    });

    test('Preview starts on and Step input round-trips', async ({ page }) => {
        const preview = /^Preview on hover/;
        const step = pianoRollTool(page, 'Step input');

        await expectPianoRollOption(page, preview, true);
        await togglePianoRollOption(page, preview);
        await expectPianoRollOption(page, preview, false);

        await expect(step).not.toHaveAttribute('aria-checked', 'true');
        await step.click();
        await expect(step).toHaveAttribute('aria-checked', 'true');
        await pianoRollTool(page, 'Select').click();
        await expect(step).not.toHaveAttribute('aria-checked', 'true');
    });

    test('Paint takes over from Lasso', async ({ page }) => {
        const lasso = pianoRollTool(page, 'Lasso');
        const paint = pianoRollTool(page, 'Paint');

        await expect(lasso).not.toHaveAttribute('aria-checked', 'true');
        await expect(paint).not.toHaveAttribute('aria-checked', 'true');

        await lasso.click();
        await expect(lasso).toHaveAttribute('aria-checked', 'true');

        await paint.click();
        await expect(paint).toHaveAttribute('aria-checked', 'true');
        await expect(lasso).toHaveAttribute('aria-checked', 'false');
    });
});
