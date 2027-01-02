import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import {
    choosePianoRollChordType,
    choosePianoRollScaleType,
    choosePianoRollSnap,
    expectPianoRollOption,
    expectPianoRollScaleKey,
    pianoRollTool,
    togglePianoRollOption,
    togglePianoRollScaleKey,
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

test.describe('Piano roll toolbar toggles', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await focusWorkspace(page);
        await openPianoRollOnNewClip(page);
    });

    test('Fold, Constrain, and Paint round-trip through pressed', async ({ page }) => {
        const paint = pianoRollTool(page, 'Paint');

        await expectPianoRollScaleKey(page, 'Fold', false);
        await expectPianoRollScaleKey(page, 'Constrain', false);
        await expect(paint).not.toHaveAttribute('aria-checked', 'true');

        await togglePianoRollScaleKey(page, 'Fold');
        await togglePianoRollScaleKey(page, 'Constrain');
        await paint.click();
        await expectPianoRollScaleKey(page, 'Fold', true);
        await expectPianoRollScaleKey(page, 'Constrain', true);
        await expect(paint).toHaveAttribute('aria-checked', 'true');

        await togglePianoRollScaleKey(page, 'Fold');
        await togglePianoRollScaleKey(page, 'Constrain');
        await pianoRollTool(page, 'Select').click();
        await expectPianoRollScaleKey(page, 'Fold', false);
        await expectPianoRollScaleKey(page, 'Constrain', false);
        await expect(paint).not.toHaveAttribute('aria-checked', 'true');
    });

    test('Chord stamp reveals Chord type and hides it when Chord turns off', async ({ page }) => {
        const chord = pianoRollTool(page, 'Chord');

        await expect(chord).not.toHaveAttribute('aria-checked', 'true');
        await expect(chord).toHaveAccessibleName('Chord');

        await chord.click();
        await expect(chord).toHaveAttribute('aria-checked', 'true');
        await expect(chord).toHaveAccessibleName('Chord, major');

        await choosePianoRollChordType(page, 'minor');

        await pianoRollTool(page, 'Select').click();
        await expect(chord).not.toHaveAttribute('aria-checked', 'true');
        await expect(chord).toHaveAccessibleName('Chord');
    });

    test('Ghost starts on and Snap 1/32 becomes the exclusive snap', async ({ page }) => {
        const ghost = /^Ghost notes/;
        await expectPianoRollOption(page, ghost, true);
        await togglePianoRollOption(page, ghost);
        await expectPianoRollOption(page, ghost, false);

        // Note-value labels (#4801): the default gridSnap 0.25 beats is 1/16; 0.125 beats is 1/32.
        await expect(page.getByTestId('toolbar-snap')).toHaveAccessibleName('Snap 1/16');
        await choosePianoRollSnap(page, '1/32');
    });

    test('scale type changes from chromatic to major', async ({ page }) => {
        await expect(page.getByTestId('toolbar-scale')).toHaveText('Chromatic');
        await choosePianoRollScaleType(page, 'Major');
        await expect(page.getByTestId('toolbar-scale')).toHaveText('C Major');
    });
});
