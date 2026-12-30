import { type Page } from '@playwright/test';

import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

/**
 * The 12 pitch-class names the toolbar's scale-root `<select>` lists as option
 * text. Duplicated locally so the e2e test does not import app source.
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

/** Read the human-visible readout of the scale-root select (the selected option's label text). */
async function rootReadout(page: Page): Promise<string> {
    const select = page.getByTestId('toolbar-scale-root');
    const selectedIndex = Number(await select.inputValue());
    const text = await select.locator('option').nth(selectedIndex).textContent();
    return text ?? '';
}

/** True when the option at `index` is the selected (active) option of the root select. */
async function rootOptionIsActive(page: Page, index: number): Promise<boolean> {
    const select = page.getByTestId('toolbar-scale-root');
    return select
        .locator('option')
        .nth(index)
        .evaluate((option: HTMLOptionElement) => option.selected);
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
        const select = page.getByTestId('toolbar-scale-root');
        await expect(select).toBeVisible({ timeout: 5000 });

        const beforeIndex = Number(await select.inputValue());
        const targetIndex = (beforeIndex + 2) % 12;

        const beforeReadout = await rootReadout(page);
        expect(beforeReadout).toBe(KEY_NAMES[beforeIndex]);

        await select.selectOption({ index: targetIndex });
        await page.waitForTimeout(200);

        const afterReadout = await rootReadout(page);
        expect(afterReadout).toBe(KEY_NAMES[targetIndex]);
        expect(afterReadout).not.toBe(beforeReadout);

        expect(await rootOptionIsActive(page, targetIndex)).toBe(true);
        expect(await rootOptionIsActive(page, beforeIndex)).toBe(false);
    });

    test('changing the root with fold-to-scale shifts the in-scale keyboard rows', async ({ page }) => {
        const rootSelect = page.getByTestId('toolbar-scale-root');
        const typeSelect = page.getByTestId('toolbar-scale-type');
        await expect(rootSelect).toBeVisible({ timeout: 5000 });

        // The default scale type is chromatic, for which folding shows every
        // pitch class regardless of root. Pick a heptatonic scale so the folded
        // keyboard only renders the seven in-scale degrees that depend on root.
        await typeSelect.selectOption('major');
        await page.waitForTimeout(200);

        const fold = page.getByTestId('toolbar-fold-to-scale');
        await fold.click();
        await expect(fold).toHaveAttribute('aria-pressed', 'true');

        const beforeIndex = Number(await rootSelect.inputValue());
        await expect.poll(() => keyRowNoteNames(page)).toEqual(majorScaleNames(beforeIndex));

        // Move the root by a fourth (+5 semitones): always a distinct scale-degree set.
        const targetIndex = (beforeIndex + 5) % 12;
        await rootSelect.selectOption({ index: targetIndex });

        await expect.poll(() => keyRowNoteNames(page)).toEqual(majorScaleNames(targetIndex));
        expect(majorScaleNames(targetIndex)).not.toEqual(majorScaleNames(beforeIndex));
    });
});
