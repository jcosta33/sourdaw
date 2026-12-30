import { type Page } from '@playwright/test';

import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import {
    choosePianoRollScaleRoot,
    choosePianoRollScaleType,
    expectPianoRollScaleKey,
    togglePianoRollScaleKey,
    withPianoRollScaleWindow,
} from './helpers/pianoRollToolbar';

/**
 * The 12 pitch-class names the Scale window lists as its roots. Duplicated locally
 * so the e2e test does not import app source.
 */
const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

/**
 * Opens the piano roll deterministically and fails loudly if the editor does
 * not mount.
 */
async function openPianoRoll(page: Page): Promise<void> {
    const emptyStateMidiButton = page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' });
    await emptyStateMidiButton.waitFor({ state: 'visible' });
    await emptyStateMidiButton.click();
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await trackList.getByRole('row').filter({ hasText: /MIDI/i }).first().waitFor({ state: 'visible' });

    const canvas = page.getByLabel('Timeline editor surface');
    await canvas.click({ button: 'right', position: { x: 300, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await page.waitForTimeout(500);

    await canvas.dblclick({ position: { x: 300, y: 30 } });
    await expect(page.locator('[aria-label="Piano roll editor"]')).toBeVisible();
    await page.waitForTimeout(500);
}

/** The index, counted from C, of the root the Scale window shows chosen. */
async function rootIndex(page: Page): Promise<number> {
    let index = -1;
    await withPianoRollScaleWindow(page, async (scale) => {
        const roots = scale.getByTestId('toolbar-scale-root').getByRole('radio');
        await expect(roots).toHaveCount(12);
        index = await roots.evaluateAll((keys) =>
            keys.findIndex((key) => key.getAttribute('aria-checked') === 'true')
        );
    });
    return index;
}

/**
 * The pitch classes of the keyboard's rows, in name order from C. Only C and the root are written on
 * the keys, so the names come from each row's pitch.
 */
async function keyRowNoteNames(page: Page): Promise<string[]> {
    const keys = page.locator('[data-pitch]');
    await expect(keys.first()).toBeVisible();
    const pitches = await keys.evaluateAll((rows) => rows.map((row) => Number(row.getAttribute('data-pitch'))));
    const pitchClasses = new Set(pitches.map((pitch) => pitch % 12));
    return KEY_NAMES.filter((_name, pitchClass) => pitchClasses.has(pitchClass));
}

/** The seven names of the major scale on `root`, in the same order. */
function majorScaleNames(root: number): string[] {
    const pitchClasses = new Set([0, 2, 4, 5, 7, 9, 11].map((interval) => (root + interval) % 12));
    return KEY_NAMES.filter((_name, pitchClass) => pitchClasses.has(pitchClass));
}

test.describe('MIDI scale ROOT selector — depth', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openPianoRoll(page);
    });

    test('selecting a different root updates the readout and the active option', async ({ page }) => {
        const slot = page.getByTestId('toolbar-scale');
        await expect(slot).toBeVisible({ timeout: 5000 });
        // The slot names the root only once a scale is chosen.
        await choosePianoRollScaleType(page, 'Major');

        const beforeIndex = await rootIndex(page);
        const targetIndex = (beforeIndex + 2) % 12;
        await expect(slot).toHaveText(`${KEY_NAMES[beforeIndex]} Major`);

        await choosePianoRollScaleRoot(page, KEY_NAMES[targetIndex]!);

        await expect(slot).toHaveText(`${KEY_NAMES[targetIndex]} Major`);
        expect(await rootIndex(page)).toBe(targetIndex);
    });

    test('changing the root with fold-to-scale shifts the in-scale keyboard rows', async ({ page }) => {
        await expect(page.getByTestId('toolbar-scale')).toBeVisible({ timeout: 5000 });

        // The default scale type is chromatic, for which folding shows every
        // pitch class regardless of root. Pick a heptatonic scale so the folded
        // keyboard only renders the seven in-scale degrees that depend on root.
        await choosePianoRollScaleType(page, 'Major');

        await togglePianoRollScaleKey(page, 'Fold');
        await expectPianoRollScaleKey(page, 'Fold', true);

        const beforeIndex = await rootIndex(page);
        await expect.poll(() => keyRowNoteNames(page)).toEqual(majorScaleNames(beforeIndex));

        // Move the root by a fourth (+5 semitones): always a distinct scale-degree set.
        const targetIndex = (beforeIndex + 5) % 12;
        await choosePianoRollScaleRoot(page, KEY_NAMES[targetIndex]!);

        await expect.poll(() => keyRowNoteNames(page)).toEqual(majorScaleNames(targetIndex));
        expect(majorScaleNames(targetIndex)).not.toEqual(majorScaleNames(beforeIndex));
    });
});
