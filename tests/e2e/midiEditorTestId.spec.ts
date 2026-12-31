import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import {
    expectPianoRollOption,
    expectPianoRollScaleKey,
    pianoRollTool,
    togglePianoRollOption,
    togglePianoRollScaleKey,
} from './helpers/pianoRollToolbar';

async function createMidiTrackAndClip(page: import('@playwright/test').Page): Promise<void> {
    const emptyStateMidiButton = page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' });
    await emptyStateMidiButton.waitFor({ state: 'visible' });
    await emptyStateMidiButton.click();

    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await trackList.getByRole('row').filter({ hasText: /MIDI/i }).first().waitFor({ state: 'visible' });

    const canvas = page.getByLabel('Timeline editor surface');
    await expect(canvas).toBeVisible();
    await canvas.click({ button: 'right', position: { x: 300, y: 30 } });

    const addClipItem = page.getByRole('menuitem', { name: /Add Clip Here/i });
    await expect(addClipItem).toBeVisible();
    await addClipItem.click();
    await page.waitForTimeout(500);
}

async function openPianoRoll(page: import('@playwright/test').Page): Promise<void> {
    const canvas = page.getByLabel('Timeline editor surface');
    await canvas.dblclick({ position: { x: 300, y: 30 } });
    const pianoRoll = page.locator('[aria-label="Piano roll editor"]');
    await expect(pianoRoll).toBeVisible();
    await page.waitForTimeout(500);
}

test.describe('MIDI Editor toolbar — test-id targeted', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await createMidiTrackAndClip(page);
        await openPianoRoll(page);
    });

    test('paint mode toggles aria-pressed on → off', async ({ page }) => {
        const paint = page.getByTestId('toolbar-paint');
        await expect(paint).toBeVisible();
        await expect(paint).toHaveAttribute('aria-checked', 'false');

        await paint.click();
        await expect(paint).toHaveAttribute('aria-checked', 'true');

        await pianoRollTool(page, 'Select').click();
        await expect(paint).toHaveAttribute('aria-checked', 'false');
    });

    test('ghost notes toggle round-trips aria-checked', async ({ page }) => {
        await expectPianoRollOption(page, /^Ghost notes/, true);
        await togglePianoRollOption(page, /^Ghost notes/);
        await expectPianoRollOption(page, /^Ghost notes/, false);
    });

    test('fold-to-scale toggle round-trips aria-pressed', async ({ page }) => {
        await expectPianoRollScaleKey(page, 'Fold', false);
        await togglePianoRollScaleKey(page, 'Fold');
        await expectPianoRollScaleKey(page, 'Fold', true);
        await togglePianoRollScaleKey(page, 'Fold');
        await expectPianoRollScaleKey(page, 'Fold', false);
    });

    test('step input tool round-trips aria-checked', async ({ page }) => {
        const step = page.getByTestId('toolbar-step-input');
        await expect(step).toBeVisible();
        await expect(step).toHaveAttribute('aria-checked', 'false');

        await step.click();
        await expect(step).toHaveAttribute('aria-checked', 'true');

        await pianoRollTool(page, 'Select').click();
        await expect(step).toHaveAttribute('aria-checked', 'false');
    });

    test('constrain-to-scale toggle round-trips aria-pressed', async ({ page }) => {
        await expectPianoRollScaleKey(page, 'Constrain', false);
        await togglePianoRollScaleKey(page, 'Constrain');
        await expectPianoRollScaleKey(page, 'Constrain', true);
    });

    test('chord stamp tool round-trips aria-checked', async ({ page }) => {
        const chord = page.getByTestId('toolbar-chord');
        await expect(chord).toBeVisible();
        await expect(chord).toHaveAttribute('aria-checked', 'false');

        await chord.click();
        await expect(chord).toHaveAttribute('aria-checked', 'true');

        await pianoRollTool(page, 'Select').click();
        await expect(chord).toHaveAttribute('aria-checked', 'false');
    });

    test('second lane toggle round-trips aria-checked', async ({ page }) => {
        await expectPianoRollOption(page, /^Second lane/, false);
        await togglePianoRollOption(page, /^Second lane/);
        await expectPianoRollOption(page, /^Second lane/, true);
    });

    test('drawing notes in piano roll enables undo', async ({ page }) => {
        const pianoRoll = page.locator('[aria-label="Piano roll editor"]');

        // Draw 3 notes.
        await pianoRoll.dblclick({ position: { x: 80, y: 120 } });
        await page.waitForTimeout(200);
        await pianoRoll.dblclick({ position: { x: 160, y: 140 } });
        await page.waitForTimeout(200);
        await pianoRoll.dblclick({ position: { x: 240, y: 100 } });
        await page.waitForTimeout(300);

        // Undo must be enabled.
        const undoButton = page.getByRole('button', { name: 'Undo', exact: true });
        await expect(undoButton).not.toBeDisabled();

        // Undo one note.
        await undoButton.click();
        await page.waitForTimeout(300);

        // Redo must now be enabled.
        const redoButton = page.getByRole('button', { name: 'Redo', exact: true });
        await expect(redoButton).not.toBeDisabled();
    });
});
